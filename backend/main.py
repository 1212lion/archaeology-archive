import os
import base64
import json
import re
from io import BytesIO
from statistics import mean
from threading import BoundedSemaphore

from starlette.concurrency import run_in_threadpool

import cv2
import fitz
import numpy as np
import pytesseract
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image, ImageEnhance, ImageFilter, ImageOps

TESSERACT_CMD = os.getenv(
    "TESSERACT_CMD",
    r"C:\Program Files\Tesseract-OCR\tesseract.exe",
)
pytesseract.pytesseract.tesseract_cmd = TESSERACT_CMD

app = FastAPI(title="Archaeology Archive OCR API")

# 무료 인스턴스의 메모리 고갈을 막기 위해 무거운 OCR 작업은 한 번에 하나씩 처리합니다.
_OCR_SEMAPHORE = BoundedSemaphore(1)

def run_limited_ocr(func, *args, **kwargs):
    with _OCR_SEMAPHORE:
        return func(*args, **kwargs)

# 배포 환경에서는 ALLOWED_ORIGINS 환경변수에 프론트엔드 주소를 쉼표로 입력합니다.
# 예: https://your-archive.vercel.app,http://localhost:5173
allowed_origins = [
    origin.strip()
    for origin in os.getenv(
        "ALLOWED_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173",
    ).split(",")
    if origin.strip()
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

PAGE_TYPE_TO_PSM = {
    "본문": 4,
    "목차": 6,
    "표": 3,
    "도판": 4,
}


def render_pdf_page(pdf_bytes: bytes, page_number: int) -> Image.Image:
    """PDF의 지정 페이지를 메모리 부담을 줄인 240 DPI 이미지로 변환합니다."""
    try:
        document = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"PDF 파일을 열 수 없습니다: {exc}")

    try:
        if page_number < 1 or page_number > document.page_count:
            raise HTTPException(
                status_code=400,
                detail=f"페이지 번호는 1부터 {document.page_count} 사이여야 합니다.",
            )
        page = document.load_page(page_number - 1)
        pixmap = page.get_pixmap(
            matrix=fitz.Matrix(240 / 72, 240 / 72),
            alpha=False,
        )
        return Image.frombytes("RGB", [pixmap.width, pixmap.height], pixmap.samples)
    finally:
        document.close()


def render_pdf_page_for_detection(pdf_bytes: bytes, page_number: int) -> Image.Image:
    """표 검출용으로 PDF 페이지를 180 DPI 이미지로 변환합니다."""
    try:
        document = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"PDF 파일을 열 수 없습니다: {exc}")

    try:
        if page_number < 1 or page_number > document.page_count:
            raise HTTPException(
                status_code=400,
                detail=f"페이지 번호는 1부터 {document.page_count} 사이여야 합니다.",
            )
        page = document.load_page(page_number - 1)
        pixmap = page.get_pixmap(
            matrix=fitz.Matrix(180 / 72, 180 / 72),
            alpha=False,
        )
        return Image.frombytes("RGB", [pixmap.width, pixmap.height], pixmap.samples)
    finally:
        document.close()


def detect_table_regions(image: Image.Image) -> list[dict]:
    """
    수평선·수직선 기반으로 표 후보 영역을 검출합니다.
    반환 좌표는 원본 페이지 이미지 기준 픽셀 및 0~1 정규화 좌표입니다.
    """
    rgb = np.array(image.convert("RGB"))
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)

    # 문서 배경과 글자 대비를 확보하고, 표 선을 강조합니다.
    binary = cv2.adaptiveThreshold(
        gray,
        255,
        cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY_INV,
        31,
        10,
    )

    height, width = binary.shape

    # 페이지 크기에 비례해 선 검출 커널을 설정합니다.
    horizontal_length = max(25, width // 35)
    vertical_length = max(20, height // 45)

    horizontal_kernel = cv2.getStructuringElement(
        cv2.MORPH_RECT, (horizontal_length, 1)
    )
    vertical_kernel = cv2.getStructuringElement(
        cv2.MORPH_RECT, (1, vertical_length)
    )

    horizontal_lines = cv2.morphologyEx(
        binary, cv2.MORPH_OPEN, horizontal_kernel, iterations=1
    )
    vertical_lines = cv2.morphologyEx(
        binary, cv2.MORPH_OPEN, vertical_kernel, iterations=1
    )

    table_mask = cv2.add(horizontal_lines, vertical_lines)

    # 표의 선과 셀 경계가 하나의 후보 영역으로 연결되도록 확장합니다.
    merge_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (17, 9))
    merged = cv2.dilate(table_mask, merge_kernel, iterations=2)

    contours, _ = cv2.findContours(
        merged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE
    )

    candidates = []
    page_area = width * height

    for contour in contours:
        x, y, w, h = cv2.boundingRect(contour)
        area = w * h
        area_ratio = area / page_area

        # 너무 작거나 페이지 전체에 가까운 후보는 제외합니다.
        if area_ratio < 0.008 or area_ratio > 0.92:
            continue
        if w < width * 0.12 or h < height * 0.025:
            continue

        # 선의 양방향 존재 정도를 간단한 후보 점수로 계산합니다.
        roi_h = horizontal_lines[y:y + h, x:x + w]
        roi_v = vertical_lines[y:y + h, x:x + w]
        horizontal_coverage = float(np.count_nonzero(roi_h)) / max(1, roi_h.size)
        vertical_coverage = float(np.count_nonzero(roi_v)) / max(1, roi_v.size)
        score = min(0.99, 0.5 + (horizontal_coverage + vertical_coverage) * 4)

        pad_x = max(4, int(w * 0.008))
        pad_y = max(4, int(h * 0.008))
        x0 = max(0, x - pad_x)
        y0 = max(0, y - pad_y)
        x1 = min(width, x + w + pad_x)
        y1 = min(height, y + h + pad_y)

        candidates.append({
            "x": int(x0),
            "y": int(y0),
            "width": int(x1 - x0),
            "height": int(y1 - y0),
            "confidence": round(score, 2),
        })

    # 겹치거나 거의 포함되는 후보를 중복 반환하지 않습니다.
    candidates.sort(key=lambda item: item["width"] * item["height"], reverse=True)
    filtered = []
    for candidate in candidates:
        cx1 = candidate["x"] + candidate["width"]
        cy1 = candidate["y"] + candidate["height"]
        overlaps = False
        for kept in filtered:
            kx1 = kept["x"] + kept["width"]
            ky1 = kept["y"] + kept["height"]
            ix0 = max(candidate["x"], kept["x"])
            iy0 = max(candidate["y"], kept["y"])
            ix1 = min(cx1, kx1)
            iy1 = min(cy1, ky1)
            intersection = max(0, ix1 - ix0) * max(0, iy1 - iy0)
            smaller_area = min(
                candidate["width"] * candidate["height"],
                kept["width"] * kept["height"],
            )
            if smaller_area and intersection / smaller_area > 0.65:
                overlaps = True
                break
        if not overlaps:
            filtered.append(candidate)

    filtered.sort(key=lambda item: (item["y"], item["x"]))

    regions = []
    for index, item in enumerate(filtered, start=1):
        x, y = item["x"], item["y"]
        w, h = item["width"], item["height"]
        regions.append({
            "id": index,
            "x": x,
            "y": y,
            "width": w,
            "height": h,
            "x_normalized": round(x / width, 6),
            "y_normalized": round(y / height, 6),
            "width_normalized": round(w / width, 6),
            "height_normalized": round(h / height, 6),
            "confidence": item["confidence"],
        })

    return regions


def preprocess_image(image: Image.Image) -> Image.Image:
    """한글 인식률 비교를 위해 공통 전처리를 적용합니다."""
    image = ImageOps.grayscale(image)
    image = ImageOps.autocontrast(image)
    image = ImageEnhance.Contrast(image).enhance(1.5)
    image = image.filter(ImageFilter.UnsharpMask(radius=1, percent=150, threshold=3))
    return image.resize(
        (int(image.width * 1.2), int(image.height * 1.2)),
        Image.Resampling.LANCZOS,
    )


def calculate_mean_confidence(image: Image.Image, psm: int) -> float | None:
    """Tesseract 단어별 신뢰도에서 유효한 값만 평균냅니다."""
    data = pytesseract.image_to_data(
        image,
        lang="kor+eng",
        config=f"--oem 1 --psm {psm}",
        output_type=pytesseract.Output.DICT,
    )
    confidences = []
    for value in data.get("conf", []):
        try:
            confidence = float(value)
            if confidence >= 0:
                confidences.append(confidence)
        except (TypeError, ValueError):
            continue
    return round(mean(confidences), 2) if confidences else None


def get_psm_for_page_type(page_type: str) -> int:
    """페이지 유형을 해당 OCR PSM 설정으로 변환합니다."""
    if page_type not in PAGE_TYPE_TO_PSM:
        allowed = ", ".join(PAGE_TYPE_TO_PSM.keys())
        raise HTTPException(
            status_code=400,
            detail=f"페이지 유형이 올바르지 않습니다. 사용 가능 유형: {allowed}",
        )
    return PAGE_TYPE_TO_PSM[page_type]


@app.get("/health")
def health():
    return {
        "status": "ok",
        "tesseract_cmd": pytesseract.pytesseract.tesseract_cmd,
        "opencv_version": cv2.__version__,
    }


@app.post("/api/table/detect")
async def detect_table(
    file: UploadFile = File(...),
    page_number: int = Form(...),
):
    """지정한 PDF 페이지에서 표 후보 영역을 자동 검출합니다."""
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="PDF 파일만 업로드할 수 있습니다.")

    pdf_bytes = await file.read()
    image = render_pdf_page_for_detection(pdf_bytes, page_number)
    regions = detect_table_regions(image)

    return {
        "page_number": page_number,
        "page_width": image.width,
        "page_height": image.height,
        "dpi": 180,
        "detection_method": "opencv_horizontal_vertical_lines",
        "region_count": len(regions),
        "regions": regions,
        "message": (
            "표 후보 영역을 검출했습니다. PDF 미리보기에서 영역을 확인해 주세요."
            if regions
            else "표 후보 영역을 자동으로 찾지 못했습니다. 사용자가 직접 영역을 지정해야 합니다."
        ),
    }


def group_projection_lines(mask: np.ndarray, axis: int, threshold_ratio: float, min_gap: int = 2) -> list[int]:
    """선 마스크의 픽셀 투영값을 이용해 가로/세로 경계 위치를 묶습니다."""
    projection = np.count_nonzero(mask, axis=axis)
    span = mask.shape[1] if axis == 0 else mask.shape[0]
    active = projection >= max(3, int(span * threshold_ratio))

    indices = np.flatnonzero(active)
    if len(indices) == 0:
        return []

    groups = []
    start = previous = int(indices[0])
    for value in indices[1:]:
        value = int(value)
        if value - previous > min_gap + 1:
            groups.append((start, previous))
            start = value
        previous = value
    groups.append((start, previous))
    return [int(round((a + b) / 2)) for a, b in groups]


def detect_table_grid(image: Image.Image) -> dict:
    """
    잘라낸 표 이미지에서 행·열 경계선을 검출합니다.
    반환하는 셀은 경계선 교차 기준의 직사각형 영역이며,
    병합 셀의 의미적 구조까지 판별하는 기능은 아닙니다.
    """
    rgb = np.array(image.convert("RGB"))
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    height, width = gray.shape

    if width < 40 or height < 40:
        raise HTTPException(status_code=400, detail="표 이미지가 너무 작습니다.")

    binary = cv2.adaptiveThreshold(
        gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY_INV, 31, 10
    )

    horizontal_len = max(20, width // 30)
    vertical_len = max(20, height // 30)
    horizontal_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (horizontal_len, 1))
    vertical_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (1, vertical_len))

    horizontal = cv2.morphologyEx(binary, cv2.MORPH_OPEN, horizontal_kernel, iterations=1)
    vertical = cv2.morphologyEx(binary, cv2.MORPH_OPEN, vertical_kernel, iterations=1)

    # 끊어진 선을 약간 연결하되, 서로 다른 경계가 합쳐지지 않도록 작은 커널을 사용합니다.
    horizontal = cv2.dilate(horizontal, cv2.getStructuringElement(cv2.MORPH_RECT, (3, 1)), iterations=1)
    vertical = cv2.dilate(vertical, cv2.getStructuringElement(cv2.MORPH_RECT, (1, 3)), iterations=1)

    row_lines = group_projection_lines(horizontal, axis=1, threshold_ratio=0.38, min_gap=2)
    col_lines = group_projection_lines(vertical, axis=0, threshold_ratio=0.22, min_gap=2)

    # 표 외곽선이 약하게 끊긴 경우에도 이미지 가장자리 근처 선을 보완합니다.
    def add_outer_edges(lines: list[int], limit: int, tolerance: int = 8) -> list[int]:
        result = list(lines)
        if not result or result[0] > tolerance:
            result.insert(0, 0)
        if not result or limit - 1 - result[-1] > tolerance:
            result.append(limit - 1)
        return sorted(set(max(0, min(limit - 1, int(v))) for v in result))

    row_lines = add_outer_edges(row_lines, height)
    col_lines = add_outer_edges(col_lines, width)

    # 너무 가까운 검출선은 중복으로 간주해 하나로 합칩니다.
    def merge_close(lines: list[int], min_distance: int = 5) -> list[int]:
        merged = []
        for value in lines:
            if not merged or value - merged[-1] >= min_distance:
                merged.append(value)
            elif value == lines[-1]:
                merged[-1] = value
        return merged

    row_lines = merge_close(row_lines)
    col_lines = merge_close(col_lines)

    cells = []
    for row_index in range(max(0, len(row_lines) - 1)):
        y0, y1 = row_lines[row_index], row_lines[row_index + 1]
        if y1 - y0 < 4:
            continue
        for col_index in range(max(0, len(col_lines) - 1)):
            x0, x1 = col_lines[col_index], col_lines[col_index + 1]
            if x1 - x0 < 4:
                continue
            cells.append({
                "row": row_index + 1,
                "column": col_index + 1,
                "x": x0, "y": y0,
                "width": x1 - x0, "height": y1 - y0,
                "x_normalized": round(x0 / width, 6),
                "y_normalized": round(y0 / height, 6),
                "width_normalized": round((x1 - x0) / width, 6),
                "height_normalized": round((y1 - y0) / height, 6),
            })

    return {
        "image_width": width,
        "image_height": height,
        "row_boundaries": row_lines,
        "column_boundaries": col_lines,
        "row_count": max(0, len(row_lines) - 1),
        "column_count": max(0, len(col_lines) - 1),
        "cell_count": len(cells),
        "cells": cells,
        "detection_method": "opencv_morphology_projection",
        "note": "셀은 검출된 가로·세로 경계의 교차 영역입니다. 병합 셀 구조는 별도 검수가 필요합니다.",
    }



@app.post("/api/table/grid")
async def detect_table_grid_endpoint(file: UploadFile = File(...)):
    """사용자가 선택한 표 영역 이미지에서 행·열 경계를 검출합니다."""
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="표 영역 이미지 파일만 업로드할 수 있습니다.")
    image_bytes = await file.read()
    if not image_bytes:
        raise HTTPException(status_code=400, detail="업로드된 표 이미지가 비어 있습니다.")
    try:
        image = Image.open(BytesIO(image_bytes)).convert("RGB")
        return detect_table_grid(image)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"표 구조 분석 오류: {exc}")


def classify_table_cell(row_index: int, column_index: int, row_count: int, column_count: int) -> dict:
    """
    현재 시연 대상인 연대측정표의 행·열 위치를 바탕으로 셀 유형을 분류합니다.
    1~3행은 머리글, 4행부터는 데이터 행으로 취급합니다.
    이 분류는 표의 위치 규칙에 따른 추정이며, 병합 셀 의미를 판독하는 기능은 아닙니다.
    """
    if row_index == 1:
        return {
            "cell_type": "table_title",
            "cell_type_label": "표 상단 제목",
            "expected_content": "한글·영문 제목",
            "classification_basis": "1행 위치 규칙",
        }
    if row_index == 2:
        return {
            "cell_type": "institution_header",
            "cell_type_label": "측정기관 머리글",
            "expected_content": "기관명·측정 구분",
            "classification_basis": "2행 위치 규칙",
        }
    if row_index == 3:
        header_types = {
            1: ("header_number", "연번 머리글", "한글"),
            2: ("header_feature", "유구명 머리글", "한글"),
            3: ("header_sample", "시료 종류 머리글", "한글"),
            4: ("header_bp", "BP 머리글", "영문"),
            5: ("header_calibrated_age", "보정연대 머리글", "영문·괄호"),
            6: ("header_bp", "BP 머리글", "영문"),
            7: ("header_calibrated_age", "보정연대 머리글", "영문·괄호"),
        }
        item = header_types.get(column_index)
        if item:
            return {
                "cell_type": item[0],
                "cell_type_label": item[1],
                "expected_content": item[2],
                "classification_basis": "3행 열 위치 규칙",
            }

    data_types = {
        1: ("record_number", "연번", "숫자"),
        2: ("feature_name", "유구명", "한글·숫자·괄호"),
        3: ("sample_type", "시료 종류", "한글"),
        4: ("bp_value", "서울대 BP", "숫자·± 기호"),
        5: ("calibrated_age", "서울대 보정연대", "숫자·to"),
        6: ("bp_value", "BETA BP", "숫자·± 기호"),
        7: ("calibrated_age", "BETA 보정연대", "숫자·to"),
    }
    item = data_types.get(column_index)
    if item and row_index >= 4:
        return {
            "cell_type": item[0],
            "cell_type_label": item[1],
            "expected_content": item[2],
            "classification_basis": "데이터 행의 열 위치 규칙",
        }

    return {
        "cell_type": "unclassified",
        "cell_type_label": "미분류",
        "expected_content": "내용 확인 필요",
        "classification_basis": "등록된 표 구조 규칙과 일치하지 않음",
    }



def get_cell_ocr_profile(row_index: int, column_index: int) -> dict:
    """연대측정표의 열 의미에 맞춰 OCR 언어·문자 범위·페이지 분할 방식을 정합니다."""
    if row_index <= 3:
        return {
            "profile": "header",
            "label": "머리글",
            "lang": "kor+eng",
            "psm": 6,
            "whitelist": None,
        }

    profiles = {
        1: ("record_number", "연번", "eng", 7, "0123456789"),
        2: ("feature_name", "유구명", "kor+eng", 7, None),
        3: ("sample_type", "시료 종류", "kor", 7, None),
        4: ("bp_value", "BP 측정값", "eng", 7, "0123456789±+-"),
        5: ("calibrated_age", "보정연대", "eng", 7, "0123456789toTO-–— "),
        6: ("bp_value", "BP 측정값", "eng", 7, "0123456789±+-"),
        7: ("calibrated_age", "보정연대", "eng", 7, "0123456789toTO-–— "),
    }
    item = profiles.get(column_index)
    if not item:
        return {
            "profile": "general",
            "label": "일반 셀",
            "lang": "kor+eng",
            "psm": 7,
            "whitelist": None,
        }
    return {
        "profile": item[0],
        "label": item[1],
        "lang": item[2],
        "psm": item[3],
        "whitelist": item[4],
    }


def run_cell_ocr(image: Image.Image, profile: dict, psm: int | None = None) -> dict:
    """프로필에 맞춰 OCR하고 텍스트와 단어 신뢰도를 함께 반환합니다."""
    selected_psm = psm or profile["psm"]
    config = f"--oem 1 --psm {selected_psm}"
    if profile.get("whitelist"):
        # pytesseract는 config 문자열을 shlex로 분리하므로,
        # 따옴표나 공백을 포함하지 않는 문자 제한값을 전달합니다.
        # 공백은 OCR 결과의 단어 간격으로 처리되므로 whitelist에서 제외합니다.
        safe_whitelist = re.sub(r'\\s+', '', str(profile["whitelist"]))
        safe_whitelist = safe_whitelist.replace('"', "").replace("'", "")
        config += f" -c tessedit_char_whitelist={safe_whitelist}"

    language = profile["lang"]
    text = pytesseract.image_to_string(image, lang=language, config=config).strip()
    data = pytesseract.image_to_data(
        image,
        lang=language,
        config=config,
        output_type=pytesseract.Output.DICT,
    )

    scores = []
    for raw in data.get("conf", []):
        try:
            value = float(raw)
            if value >= 0:
                scores.append(value)
        except (TypeError, ValueError):
            continue

    confidence = round(mean(scores), 2) if scores else None
    return {
        "text": text,
        "confidence": confidence,
        "psm": selected_psm,
        "language": language,
        "config": config,
    }


def ocr_table_cells(image: Image.Image, row_boundaries: list[int], column_boundaries: list[int]) -> dict:
    """검출된 행·열 경계를 기준으로 각 셀을 분리해 개별 OCR합니다."""
    rgb = np.array(image.convert("RGB"))
    height, width = rgb.shape[:2]
    rows = sorted(set(int(v) for v in row_boundaries if 0 <= int(v) < height))
    cols = sorted(set(int(v) for v in column_boundaries if 0 <= int(v) < width))
    if len(rows) < 2 or len(cols) < 2:
        raise HTTPException(status_code=400, detail="행·열 경계가 충분하지 않습니다. 먼저 표 구조 분석을 실행해 주세요.")
    if len(rows) > 100 or len(cols) > 40:
        raise HTTPException(status_code=400, detail="검출된 행 또는 열이 너무 많습니다.")

    output_rows = []
    all_confidences = []
    for ri, (y0, y1) in enumerate(zip(rows, rows[1:]), start=1):
        row_cells = []
        for ci, (x0, x1) in enumerate(zip(cols, cols[1:]), start=1):
            # 경계선 자체가 글자에 섞이지 않도록 셀 안쪽을 약간 잘라냅니다.
            pad_x = max(2, int((x1 - x0) * 0.025))
            pad_y = max(2, int((y1 - y0) * 0.06))
            left, right = min(x1 - 1, x0 + pad_x), max(x0 + 1, x1 - pad_x)
            top, bottom = min(y1 - 1, y0 + pad_y), max(y0 + 1, y1 - pad_y)
            crop = Image.fromarray(rgb[top:bottom, left:right]).convert("L")
            crop = ImageOps.autocontrast(crop)
            crop = ImageEnhance.Contrast(crop).enhance(1.35)
            crop = crop.filter(ImageFilter.UnsharpMask(radius=1, percent=140, threshold=3))

            # OCR에 사용되는 동일 셀 경계에서 미리보기 이미지를 만듭니다.
            preview = crop.copy()
            preview.thumbnail((320, 220), Image.Resampling.LANCZOS)
            preview_buffer = BytesIO()
            preview.save(preview_buffer, format="JPEG", quality=65, optimize=True)
            image_preview = "data:image/jpeg;base64," + base64.b64encode(preview_buffer.getvalue()).decode("ascii")

            # 작은 셀의 글자를 확대하되 지나치게 큰 이미지는 제한합니다.
            scale = min(4.0, max(2.0, 900 / max(1, crop.width)))
            crop = crop.resize(
                (max(1, int(crop.width * scale)), max(1, int(crop.height * scale))),
                Image.Resampling.LANCZOS,
            )

            profile = get_cell_ocr_profile(ri, ci)
            try:
                primary = run_cell_ocr(crop, profile)
                candidates = [{
                    "text": primary["text"],
                    "confidence": primary["confidence"],
                    "psm": primary["psm"],
                    "method": "열 유형별 기본 설정",
                }]

                # 숫자·기호 열에서 결과가 비었거나 신뢰도가 낮으면 다른 PSM으로 한 번 더 확인합니다.
                if profile["profile"] in ("bp_value", "calibrated_age") and (
                    not primary["text"] or primary["confidence"] is None or primary["confidence"] < 75
                ):
                    alternate_psm = 8
                    alternate = run_cell_ocr(crop, profile, psm=alternate_psm)
                    candidates.append({
                        "text": alternate["text"],
                        "confidence": alternate["confidence"],
                        "psm": alternate["psm"],
                        "method": "대체 PSM 재인식",
                    })

                valid_candidates = [
                    item for item in candidates
                    if item["confidence"] is not None
                ]
                chosen = max(
                    valid_candidates,
                    key=lambda item: item["confidence"],
                ) if valid_candidates else candidates[0]

                text = chosen["text"]
                confidence = chosen["confidence"]
                if confidence is not None:
                    all_confidences.append(confidence)

                review_reasons = []
                if not text:
                    review_reasons.append("인식 결과 없음")
                if confidence is None or confidence < 75:
                    review_reasons.append("신뢰도 기준 미달")
                if profile["profile"] == "bp_value" and text:
                    import re
                    if not re.search(r"\d+\s*[±+\-]\s*\d+", text):
                        review_reasons.append("BP 숫자±오차 형식 확인 필요")
                if profile["profile"] == "calibrated_age" and text:
                    import re
                    if not re.search(r"\d", text):
                        review_reasons.append("보정연대 숫자 확인 필요")

            except pytesseract.TesseractNotFoundError:
                raise HTTPException(status_code=500, detail="Tesseract 실행 파일을 찾을 수 없습니다.")
            except pytesseract.TesseractError as exc:
                raise HTTPException(status_code=500, detail=f"셀 OCR 처리 오류: {exc}")

            classification = classify_table_cell(
                row_index=ri,
                column_index=ci,
                row_count=len(rows) - 1,
                column_count=len(cols) - 1,
            )
            row_cells.append({
                "row": ri,
                "column": ci,
                "text": text,
                "confidence": confidence,
                "ocr_profile": profile["profile"],
                "ocr_language": profile["lang"],
                "ocr_psm": chosen.get("psm"),
                "ocr_candidates": candidates,
                "review_required": bool(review_reasons),
                "review_reasons": review_reasons,
                "x": x0,
                "y": y0,
                "width": x1 - x0,
                "height": y1 - y0,
                "image_preview": image_preview,
                **classification,
            })
        output_rows.append(row_cells)

    classification_counts = {}
    for output_row in output_rows:
        for cell in output_row:
            label = cell["cell_type_label"]
            classification_counts[label] = classification_counts.get(label, 0) + 1

    return {
        "row_count": len(output_rows), "column_count": len(cols) - 1,
        "cell_count": sum(len(row) for row in output_rows),
        "mean_confidence": round(mean(all_confidences), 2) if all_confidences else None,
        "classification_counts": classification_counts,
        "classification_method": "position_based_excavation_dating_table_v1",
        "ocr_method": "column_specific_profiles_with_low_confidence_retry",
        "review_threshold": 75,
        "confidence_note": "Tesseract 신뢰도는 정답 확률이 아니며, 75 미만은 우선 검수 대상으로 표시하는 운영 기준입니다.",
        "rows": output_rows,
        "note": "셀 유형별 언어·문자 범위·PSM을 적용합니다. BP 및 보정연대 열은 기본 인식 결과가 비었거나 신뢰도 75 미만이면 대체 PSM으로 재인식합니다. 자동 선택은 후보 중 Tesseract 신뢰도가 높은 결과를 우선한 것이므로 원문 대조 검수가 필요합니다.",
    }


@app.post("/api/table/ocr-cells")
async def ocr_table_cells_endpoint(
    file: UploadFile = File(...),
    row_boundaries: str = Form(...),
    column_boundaries: str = Form(...),
):
    """표 이미지와 경계 좌표를 받아 셀 단위 OCR 결과를 반환합니다."""
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="표 이미지 파일만 업로드할 수 있습니다.")
    try:
        rows = json.loads(row_boundaries)
        cols = json.loads(column_boundaries)
        if not isinstance(rows, list) or not isinstance(cols, list):
            raise ValueError("경계 좌표는 배열이어야 합니다.")
        image_bytes = await file.read()
        image = Image.open(BytesIO(image_bytes)).convert("RGB")
        return ocr_table_cells(image, rows, cols)
    except HTTPException:
        raise
    except (ValueError, TypeError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=400, detail=f"경계 좌표 또는 이미지 형식이 올바르지 않습니다: {exc}")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"셀 단위 OCR 오류: {exc}")


def _process_pdf_table_cells(
    pdf_bytes: bytes, page_number: int, region_x: float, region_y: float,
    region_width: float, region_height: float, row_norm: list[float],
    col_norm: list[float], dpi: int
) -> dict:
    """선택한 PDF 표 영역만 렌더링하고 셀 OCR을 수행합니다."""
    try:
        document = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"PDF 파일을 열 수 없습니다: {exc}")
    try:
        if page_number > document.page_count:
            raise HTTPException(status_code=400, detail=f"페이지 번호는 1부터 {document.page_count} 사이여야 합니다.")
        page = document.load_page(page_number - 1)
        page_rect = page.rect
        clip_rect = fitz.Rect(
            page_rect.x0 + region_x * page_rect.width,
            page_rect.y0 + region_y * page_rect.height,
            page_rect.x0 + (region_x + region_width) * page_rect.width,
            page_rect.y0 + (region_y + region_height) * page_rect.height,
        )
        pixmap = page.get_pixmap(
            matrix=fitz.Matrix(dpi / 72, dpi / 72), clip=clip_rect, alpha=False
        )
        table_image = Image.frombytes("RGB", [pixmap.width, pixmap.height], pixmap.samples)
        source_page_width = int(round(page_rect.width * dpi / 72))
        source_page_height = int(round(page_rect.height * dpi / 72))
    finally:
        document.close()

    row_pixels = [int(round(value * table_image.height)) for value in row_norm]
    col_pixels = [int(round(value * table_image.width)) for value in col_norm]
    row_pixels = sorted(set(max(0, min(table_image.height - 1, value)) for value in row_pixels))
    col_pixels = sorted(set(max(0, min(table_image.width - 1, value)) for value in col_pixels))
    result = ocr_table_cells(table_image, row_pixels, col_pixels)
    result.update({
        "page_number": page_number,
        "source_dpi": dpi,
        "source_page_width": source_page_width,
        "source_page_height": source_page_height,
        "table_image_width": table_image.width,
        "table_image_height": table_image.height,
        "source_method": "original_pdf_high_resolution_render",
    })
    result["note"] = (
        "원본 PDF에서 확정한 표 영역만 잘라 렌더링한 뒤 각 셀을 독립적으로 OCR한 결과입니다. "
        "전체 페이지 고해상도 렌더링을 피하도록 메모리 사용량을 줄였습니다. "
        "병합 셀은 의미적으로 자동 병합하지 않았으며, 인식 결과는 원문과 대조해 검수해야 합니다."
    )
    return result


@app.post("/api/table/ocr-cells-from-pdf")
async def ocr_table_cells_from_pdf_endpoint(
    file: UploadFile = File(...),
    page_number: int = Form(...),
    region_x: float = Form(...),
    region_y: float = Form(...),
    region_width: float = Form(...),
    region_height: float = Form(...),
    row_boundaries_normalized: str = Form(...),
    column_boundaries_normalized: str = Form(...),
    dpi: int = Form(250),
):
    """원본 PDF에서 확정 표 영역만 잘라 렌더링한 뒤 셀별 OCR합니다."""
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="PDF 원본 파일만 업로드할 수 있습니다.")
    if page_number < 1:
        raise HTTPException(status_code=400, detail="페이지 번호는 1 이상이어야 합니다.")
    if dpi < 150 or dpi > 300:
        raise HTTPException(status_code=400, detail="DPI는 150부터 300 사이로 설정해 주세요.")
    if not (0 <= region_x < 1 and 0 <= region_y < 1 and 0 < region_width <= 1 and 0 < region_height <= 1
            and region_x + region_width <= 1.001 and region_y + region_height <= 1.001):
        raise HTTPException(status_code=400, detail="표 영역의 정규화 좌표가 올바르지 않습니다.")

    try:
        row_norm = json.loads(row_boundaries_normalized)
        col_norm = json.loads(column_boundaries_normalized)
        if not isinstance(row_norm, list) or not isinstance(col_norm, list):
            raise ValueError("행·열 경계는 배열이어야 합니다.")
        row_norm = [float(value) for value in row_norm]
        col_norm = [float(value) for value in col_norm]
        if len(row_norm) < 2 or len(col_norm) < 2:
            raise ValueError("행·열 경계가 충분하지 않습니다.")
        if len(row_norm) > 101 or len(col_norm) > 41:
            raise ValueError("검출된 행 또는 열이 너무 많습니다.")
        if any(value < 0 or value > 1 for value in row_norm + col_norm):
            raise ValueError("행·열 경계 좌표는 0~1 범위여야 합니다.")
        if row_norm != sorted(row_norm) or col_norm != sorted(col_norm):
            raise ValueError("행·열 경계 좌표는 오름차순이어야 합니다.")

        pdf_bytes = await file.read()
        if not pdf_bytes:
            raise ValueError("업로드된 PDF 파일이 비어 있습니다.")

        return await run_in_threadpool(
            run_limited_ocr,
            _process_pdf_table_cells,
            pdf_bytes, page_number, region_x, region_y, region_width, region_height,
            row_norm, col_norm, dpi,
        )
    except HTTPException:
        raise
    except (ValueError, TypeError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=400, detail=f"셀 경계 또는 PDF 정보가 올바르지 않습니다: {exc}")
    except pytesseract.TesseractNotFoundError:
        raise HTTPException(status_code=500, detail="Tesseract 실행 파일을 찾을 수 없습니다.")
    except pytesseract.TesseractError as exc:
        raise HTTPException(status_code=500, detail=f"셀 OCR 처리 오류: {exc}")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"고해상도 PDF 셀 OCR 오류: {exc}")


@app.post("/api/ocr/region")
async def ocr_region(
    file: UploadFile = File(...),
    page_number: int = Form(...),
    region_id: str = Form("1"),
):
    """사용자가 PDF에서 확정한 표 영역 이미지에 OCR을 실행합니다."""
    if page_number < 1:
        raise HTTPException(status_code=400, detail="페이지 번호는 1 이상이어야 합니다.")
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="잘라낸 표 이미지 파일만 업로드할 수 있습니다.")

    image_bytes = await file.read()
    if not image_bytes:
        raise HTTPException(status_code=400, detail="업로드된 표 이미지가 비어 있습니다.")

    try:
        image = Image.open(BytesIO(image_bytes)).convert("RGB")
        # 표 영역은 작은 글자와 셀 경계가 중요하므로 원본 비율을 유지하며 확대합니다.
        image = ImageOps.grayscale(image)
        image = ImageOps.autocontrast(image)
        image = ImageEnhance.Contrast(image).enhance(1.35)
        image = image.filter(ImageFilter.UnsharpMask(radius=1, percent=130, threshold=3))
        if image.width < 1400:
            scale = min(2.2, 1400 / max(1, image.width))
            image = image.resize(
                (int(image.width * scale), int(image.height * scale)),
                Image.Resampling.LANCZOS,
            )

        psm = PAGE_TYPE_TO_PSM["표"]
        config = f"--oem 1 --psm {psm}"
        text = pytesseract.image_to_string(image, lang="kor+eng", config=config).strip()
        data = pytesseract.image_to_data(
            image,
            lang="kor+eng",
            config=config,
            output_type=pytesseract.Output.DICT,
        )
        words = []
        confidences = []
        for index, raw_text in enumerate(data.get("text", [])):
            word = str(raw_text).strip()
            try:
                confidence = float(data.get("conf", [])[index])
            except (ValueError, TypeError, IndexError):
                confidence = -1
            if word and confidence >= 0:
                confidences.append(confidence)
                words.append({
                    "text": word,
                    "x": int(data["left"][index]),
                    "y": int(data["top"][index]),
                    "width": int(data["width"][index]),
                    "height": int(data["height"][index]),
                    "confidence": round(confidence, 2),
                    "block_num": int(data["block_num"][index]),
                    "par_num": int(data["par_num"][index]),
                    "line_num": int(data["line_num"][index]),
                    "word_num": int(data["word_num"][index]),
                })
    except pytesseract.TesseractNotFoundError:
        raise HTTPException(
            status_code=500,
            detail="Tesseract 실행 파일을 찾을 수 없습니다. TESSERACT_CMD 경로를 확인해 주세요.",
        )
    except pytesseract.TesseractError as exc:
        raise HTTPException(status_code=500, detail=f"표 영역 OCR 처리 오류: {exc}")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"표 이미지 처리 오류: {exc}")

    return {
        "page_number": page_number,
        "region_id": region_id,
        "page_type": "표",
        "text": text,
        "character_count": len(text),
        "mean_confidence": round(mean(confidences), 2) if confidences else None,
        "word_count": len(words),
        "words": words,
        "image_width": image.width,
        "image_height": image.height,
        "engine": "Tesseract",
        "languages": "kor+eng",
        "psm": psm,
        "preprocessing": "grayscale, autocontrast, contrast 1.35, unsharp mask, resize up to 3x",
    }


def _process_page_ocr(pdf_bytes: bytes, page_number: int, page_type: str, psm: int) -> dict:
    """PDF 렌더링과 OCR을 작업 스레드에서 수행합니다."""
    image = preprocess_image(render_pdf_page(pdf_bytes, page_number))
    text = pytesseract.image_to_string(
        image, lang="kor+eng", config=f"--oem 1 --psm {psm}", timeout=150
    ).strip()
    confidence = calculate_mean_confidence(image, psm)
    return {
        "page_number": page_number,
        "page_type": page_type,
        "text": text,
        "character_count": len(text),
        "mean_confidence": confidence,
        "engine": "Tesseract",
        "languages": "kor+eng",
        "dpi": 240,
        "preprocessing": "grayscale, autocontrast, contrast 1.5, unsharp mask, resize 1.2x",
        "psm": psm,
    }


@app.post("/api/ocr/page")
async def ocr_page(
    file: UploadFile = File(...),
    page_number: int = Form(...),
    page_type: str = Form("본문"),
):
    """지정한 PDF 페이지를 유형에 맞는 PSM으로 OCR 처리합니다."""
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="PDF 파일만 업로드할 수 있습니다.")

    psm = get_psm_for_page_type(page_type)
    pdf_bytes = await file.read()
    if not pdf_bytes:
        raise HTTPException(status_code=400, detail="업로드된 PDF 파일이 비어 있습니다.")

    try:
        return await run_in_threadpool(
            run_limited_ocr, _process_page_ocr, pdf_bytes, page_number, page_type, psm
        )
    except pytesseract.TesseractNotFoundError:
        raise HTTPException(
            status_code=500,
            detail="Tesseract 실행 파일을 찾을 수 없습니다. TESSERACT_CMD 경로를 확인해 주세요.",
        )
    except pytesseract.TesseractError as exc:
        raise HTTPException(status_code=500, detail=f"OCR 처리 오류: {exc}")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"페이지 OCR 처리 오류: {exc}")


@app.post("/api/ocr/compare")
async def compare_ocr(
    file: UploadFile = File(...),
    page_number: int = Form(...),
):
    """동일한 PDF 페이지를 PSM 3, 4, 6으로 각각 OCR 처리해 비교합니다."""
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="PDF 파일만 업로드할 수 있습니다.")

    pdf_bytes = await file.read()
    image = preprocess_image(render_pdf_page(pdf_bytes, page_number))
    results = []

    try:
        for psm in [3, 4, 6]:
            config = f"--oem 1 --psm {psm}"
            text = pytesseract.image_to_string(
                image,
                lang="kor+eng",
                config=config,
            ).strip()
            confidence = calculate_mean_confidence(image, psm)
            results.append({
                "psm": psm,
                "text": text,
                "character_count": len(text),
                "mean_confidence": confidence,
            })
    except pytesseract.TesseractNotFoundError:
        raise HTTPException(
            status_code=500,
            detail="Tesseract 실행 파일을 찾을 수 없습니다. TESSERACT_CMD 경로를 확인해 주세요.",
        )
    except pytesseract.TesseractError as exc:
        raise HTTPException(status_code=500, detail=f"OCR 비교 처리 오류: {exc}")

    return {
        "page_number": page_number,
        "engine": "Tesseract",
        "languages": "kor+eng",
        "dpi": 300,
        "preprocessing": "grayscale, autocontrast, contrast 1.5, unsharp mask, resize 1.5x",
        "results": results,
    }
