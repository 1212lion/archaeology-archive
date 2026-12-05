import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import { demoReports } from './data';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();

const tabs = ['전체', '보고서', '본문 내용', '유구', '유물', '사진·도면'];
const OCR_API = (import.meta.env.VITE_OCR_API_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const OCR_COMPARE_PAGE = 20; // PSM 비교 시험 전용 페이지

const ARCHIVE_DB_NAME = 'archaeologyArchiveDB';
const ARCHIVE_STORE_NAME = 'savedReports';
function openArchiveDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(ARCHIVE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(ARCHIVE_STORE_NAME)) {
        db.createObjectStore(ARCHIVE_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('저장소를 열지 못했습니다.'));
  });
}
async function putSavedReport(record) {
  const db = await openArchiveDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ARCHIVE_STORE_NAME, 'readwrite');
    tx.objectStore(ARCHIVE_STORE_NAME).put(record);
    tx.oncomplete = () => { db.close(); resolve(true); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('보고서를 저장하지 못했습니다.')); };
    tx.onabort = () => { db.close(); reject(tx.error || new Error('보고서 저장이 취소되었습니다.')); };
  });
}
async function getSavedReports() {
  const db = await openArchiveDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ARCHIVE_STORE_NAME, 'readonly');
    const request = tx.objectStore(ARCHIVE_STORE_NAME).getAll();
    request.onsuccess = () => { db.close(); resolve(request.result || []); };
    request.onerror = () => { db.close(); reject(request.error || new Error('저장 자료를 불러오지 못했습니다.')); };
  });
}
async function deleteSavedReport(id) {
  const db = await openArchiveDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ARCHIVE_STORE_NAME, 'readwrite');
    tx.objectStore(ARCHIVE_STORE_NAME).delete(id);
    tx.oncomplete = () => { db.close(); resolve(true); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('자료 삭제에 실패했습니다.')); };
  });
}

const filters = ['시대', '지역', '조사기관'];
const ERA_OPTIONS = ['구석기시대', '신석기시대', '청동기시대', '초기철기시대', '원삼국시대', '삼국시대', '남북국시대', '고려시대', '조선시대'];
const REGION_OPTIONS = ['서울·경기', '강원', '충청', '전라', '경상', '제주'];
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const VIEW_STATE_KEY = 'archaeologyArchiveViewState';
function readSavedViewState() {
  try {
    if (typeof window === 'undefined') return {};
    const saved = JSON.parse(window.sessionStorage.getItem(VIEW_STATE_KEY) || '{}');
    if (!saved || typeof saved !== 'object') return {};
    // 업로드 PDF는 브라우저 메모리의 임시 URL이므로 새로고침 후 복구할 수 없습니다.
    // 기본 시연 자료에 해당하는 선택 상태만 복구해 빈 PDF 화면을 방지합니다.
    const savedSelected = saved.selected && demoReports.some(report => report.id === saved.selected.reportId)
      ? saved.selected
      : null;
    return { ...saved, selected: savedSelected };
  } catch {
    return {};
  }
}

// OCR 셀 문자열에서 연대 후보를 추출합니다. 최종 확정 전에는 사용자가 반드시 확인합니다.
function parseChronologyFromOcr(rawText = '') {
  const text = String(rawText).replace(/,/g, '').trim();
  const values = (text.match(/\d+(?:\.\d+)?/g) || []).map(value => value.trim());
  const unit = /\bBC\b|기원전/i.test(text) ? 'BC' : 'BP';
  if (!values.length) return { value: '', uncertainty: '', relation: '±', secondValue: '', unit };
  if (values.length >= 2) {
    if (/\bOR\b|또는/i.test(text)) return { value: values[0], uncertainty: '', relation: 'or', secondValue: values[1], unit };
    if (/\bTO\b|~|～|–|—|(?<=\d)\s*-\s*(?=\d)/i.test(text)) return { value: values[0], uncertainty: '', relation: 'to', secondValue: values[1], unit };
    if (/±|\+\/-|(?<=\d)\s*\+\s*(?=\d)/.test(text)) return { value: values[0], uncertainty: values[1], relation: '±', secondValue: '', unit };
    return { value: values[0], uncertainty: '', relation: '±', secondValue: '', unit };
  }
  return { value: values[0], uncertainty: '', relation: '±', secondValue: '', unit };
}

// 검색용 정규화: 유니코드 표기와 줄바꿈·공백 차이를 줄여 한글 PDF 검색을 보완합니다.
const normalizeForSearch = (value = '') => String(value)
  .normalize('NFKC')
  .toLocaleLowerCase()
  .replace(/[\u200B-\u200D\uFEFF]/g, '')
  .replace(/[\s\u00A0]+/g, ' ')
  .trim();
const compactForSearch = (value = '') => normalizeForSearch(value).replace(/\s/g, '');
const containsQuery = (text = '', query = '') => {
  const q = normalizeForSearch(query);
  if (!q) return false;
  const normalized = normalizeForSearch(text);
  return normalized.includes(q) || compactForSearch(text).includes(compactForSearch(query));
};
const extractPageText = (items = []) => items
  .filter(item => typeof item.str === 'string' && item.str.length)
  .map(item => item.hasEOL ? `${item.str}\n` : `${item.str} `)
  .join('')
  .replace(/[\u200B-\u200D\uFEFF]/g, '')
  .replace(/[ \t]+/g, ' ')
  .replace(/ *\n */g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

function highlight(text, query) {
  if (!query.trim()) return text;
  const parts = text.split(new RegExp(`(${escapeRegExp(query.trim())})`, 'ig'));
  return parts.map((part, i) => part.toLowerCase() === query.trim().toLowerCase() ? <mark key={i}>{part}</mark> : part);
}

export default function App() {
  const [reports, setReports] = useState(demoReports);
  const [query, setQuery] = useState(() => readSavedViewState().query ?? '');
  const [activeTab, setActiveTab] = useState(() => readSavedViewState().activeTab ?? '전체');
  const [period, setPeriod] = useState(() => readSavedViewState().period ?? '전체 시대');
  const [region, setRegion] = useState(() => readSavedViewState().region ?? '전체 지역');
  const [sort, setSort] = useState(() => readSavedViewState().sort ?? '관련도순');
  const [selected, setSelected] = useState(() => readSavedViewState().selected ?? null);
  const [pdfUrl, setPdfUrl] = useState(null);
  const [pdfName, setPdfName] = useState('');
  const [status, setStatus] = useState('');
  const [recent, setRecent] = useState(() => readSavedViewState().recent ?? ['주거지', '무문토기편', '청동기시대']);
  const [showSavedMaterials, setShowSavedMaterials] = useState(() => readSavedViewState().showSavedMaterials ?? false);
  const [savedReports, setSavedReports] = useState([]);
  const [savingReport, setSavingReport] = useState(false);
  const [showVersionHistory, setShowVersionHistory] = useState(false);
  const [selectedVersionId, setSelectedVersionId] = useState(null);
  const [expandedChangeDetailsId, setExpandedChangeDetailsId] = useState(null);
  const [rollingBack, setRollingBack] = useState(false);

  const [showUpload, setShowUpload] = useState(false);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadInstitution, setUploadInstitution] = useState('');
  const [uploadYear, setUploadYear] = useState('');
  const [uploadRegion, setUploadRegion] = useState('');
  const [uploadPeriod, setUploadPeriod] = useState('');
  const [ocrPageNumber, setOcrPageNumber] = useState('20');
  const [ocrPageType, setOcrPageType] = useState('본문');
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(null);
  const [comparisonFile, setComparisonFile] = useState(null);
  const [comparisonResults, setComparisonResults] = useState(null);
  const [comparing, setComparing] = useState(false);
  const [comparisonError, setComparisonError] = useState('');
  const [tableRegions, setTableRegions] = useState([]);
  const [tableDetectionLoading, setTableDetectionLoading] = useState(false);
  const [tableDetectionError, setTableDetectionError] = useState('');
  const [selectedRegionId, setSelectedRegionId] = useState(null);
  const [cropPreviewUrl, setCropPreviewUrl] = useState('');
  const [cropPreviewError, setCropPreviewError] = useState('');
  const [regionOcrLoading, setRegionOcrLoading] = useState(false);
  const [regionOcrError, setRegionOcrError] = useState('');
  const [regionOcrResult, setRegionOcrResult] = useState(null);
  const [gridDetectionLoading, setGridDetectionLoading] = useState(false);
  const [gridDetectionError, setGridDetectionError] = useState('');
  const [gridDetectionResult, setGridDetectionResult] = useState(null);
  const [cellOcrLoading, setCellOcrLoading] = useState(false);
  const [cellOcrError, setCellOcrError] = useState('');
  const [cellOcrResult, setCellOcrResult] = useState(null);
  const [selectedCellPreview, setSelectedCellPreview] = useState(null);
  const [chronologySourceText, setChronologySourceText] = useState('');
  const [chronologyValue, setChronologyValue] = useState('');
  const [chronologyTextValue, setChronologyTextValue] = useState('');
  const [chronologyUncertainty, setChronologyUncertainty] = useState('');
  const [chronologyRelation, setChronologyRelation] = useState('±');
  const [chronologySecondValue, setChronologySecondValue] = useState('');
  const [chronologyUnit, setChronologyUnit] = useState('BP');
  const [chronologyRecords, setChronologyRecords] = useState([]);
  const [chronologyError, setChronologyError] = useState('');
  const [activeAnalysisTab, setActiveAnalysisTab] = useState('region');
  const [pdfZoom, setPdfZoom] = useState(() => readSavedViewState().pdfZoom ?? 1);
  const [viewerSplitPercent, setViewerSplitPercent] = useState(() => readSavedViewState().viewerSplitPercent ?? 58);
  const workspaceRef = useRef(null);
  const [regionTool, setRegionTool] = useState('select');
  const [confirmedRegionIds, setConfirmedRegionIds] = useState([]);
  const dragStateRef = useRef(null);
  const overlayRef = useRef(null);
  const [renderError, setRenderError] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [pageJump, setPageJump] = useState(() => readSavedViewState().pageJump ?? '1');
  const fileRef = useRef(null);
  const pdfCanvasRef = useRef(null);
  const pdfRenderTaskRef = useRef(null);
  const currentReport = selected ? reports.find(r => r.id === selected.reportId) : null;

  useEffect(() => {
    if (selected?.page) setPageJump(String(selected.page));
  }, [selected?.page]);

  // 보고서 열람 화면에서는 새로고침(F5), 탭/창 닫기, 페이지 이탈 시
  // 브라우저 기본 확인창을 띄워 실수로 작업 화면을 닫지 않도록 합니다.
  // 브라우저 보안 정책상 확인 문구와 버튼은 브라우저가 정하며,
  // 작업 데이터는 별도의 자동 임시 저장 effect가 IndexedDB에 보관합니다.
  useEffect(() => {
    if (!currentReport || currentReport.sourceType !== 'uploaded') return;

    const warnBeforeLeaving = (event) => {
      event.preventDefault();
      event.returnValue = '';
      return '';
    };

    window.addEventListener('beforeunload', warnBeforeLeaving);
    return () => window.removeEventListener('beforeunload', warnBeforeLeaving);
  }, [currentReport?.id, currentReport?.sourceType]);

  // 저장된 보고서를 열어 작업하는 동안 현재 페이지와 분석 상태를 임시 초안으로 자동 보관합니다.
  useEffect(() => {
    if (!currentReport?.saved || !selected?.reportId || currentReport.sourceType !== 'uploaded') return;
    const reportId = currentReport.id;
    const draftState = {
      page: selected.page || 1,
      analysisState: {
        tableRegions,
        selectedRegionId,
        confirmedRegionIds,
        regionOcrResult,
        gridDetectionResult,
        cropPreviewUrl,
        cellOcrResult,
        chronologyRecords,
        activeAnalysisTab,
        regionTool,
        pdfZoom,
        viewerSplitPercent,
        page: selected.page || 1
      },
      updatedAt: new Date().toISOString()
    };
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const records = await getSavedReports();
        if (cancelled) return;
        const stored = records.find(item => item.id === reportId);
        if (!stored) return;
        const updated = { ...stored, draftState };
        await putSavedReport(updated);
        if (cancelled) return;
        setSavedReports(current => current.map(item => item.id === reportId
          ? { ...item, draftState }
          : item));
        setReports(current => current.map(item => item.id === reportId
          ? { ...item, draftState }
          : item));
      } catch (error) {
        console.warn('작업 초안을 자동 저장하지 못했습니다.', error);
      }
    }, 450);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    currentReport?.id, currentReport?.saved, selected?.reportId, selected?.page,
    tableRegions, selectedRegionId, confirmedRegionIds, regionOcrResult,
    gridDetectionResult, cropPreviewUrl, cellOcrResult, chronologyRecords, activeAnalysisTab,
    regionTool, pdfZoom, viewerSplitPercent
  ]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const records = await getSavedReports();
        if (cancelled) return;
        const restored = records.map(record => {
          const pdfUrl = record.fileBlob ? URL.createObjectURL(record.fileBlob) : null;
          return { ...record, pdfUrl, sourceType: 'uploaded', saved: true };
        });
        setSavedReports(restored);
        if (restored.length) {
          setReports(current => {
            const byId = new Map(current.map(item => [item.id, item]));
            restored.forEach(item => byId.set(item.id, item));
            return [...byId.values()];
          });
        }
      } catch (error) {
        console.warn('저장한 자료를 불러오지 못했습니다.', error);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // F5 새로고침 후에도 검색어·필터·정렬·열람 중인 시연 자료 상태를 복구합니다.
  useEffect(() => {
    try {
      window.sessionStorage.setItem(VIEW_STATE_KEY, JSON.stringify({
        query, activeTab, period, region, sort, selected, recent, pdfZoom,
        viewerSplitPercent, pageJump, showSavedMaterials
      }));
    } catch (error) {
      console.warn('화면 상태를 저장하지 못했습니다.', error);
    }
  }, [query, activeTab, period, region, sort, selected, recent, pdfZoom, viewerSplitPercent, pageJump, showSavedMaterials]);

  function goHome() {
    setShowSavedMaterials(false);
    setShowVersionHistory(false);
    setSelected(null);
    setQuery('');
    setActiveTab('전체');
    setPeriod('전체 시대');
    setRegion('전체 지역');
    setTableRegions([]);
    setTableDetectionError('');
    setSelectedRegionId(null);
    setConfirmedRegionIds([]);
    setCropPreviewUrl('');
    setCropPreviewError('');
    setRegionOcrResult(null);
    setRegionOcrError('');
    setGridDetectionResult(null);
    setGridDetectionError('');
    setCellOcrResult(null);
    setSelectedCellPreview(null);
    setCellOcrError('');
  }

  function jumpToPage() {
    const page = Number(pageJump);
    const maxPage = currentReport?.pageCount || 1;
    if (!Number.isInteger(page) || page < 1 || page > maxPage) {
      setStatus(`페이지 번호는 1부터 ${maxPage} 사이로 입력해 주세요.`);
      return;
    }
    setSelected(current => current ? { ...current, page } : current);
    setTableRegions([]);
    setTableDetectionError('');
    setSelectedRegionId(null);
    setConfirmedRegionIds([]);
    setCropPreviewUrl('');
    setCropPreviewError('');
    setRegionOcrResult(null);
    setRegionOcrError('');
    setGridDetectionResult(null);
    setGridDetectionError('');
    setCellOcrResult(null);
    setSelectedCellPreview(null);
    setCellOcrError('');
  }

  // 선택된 PDF 페이지를 PDF.js 캔버스에 렌더링합니다. 표 영역 좌표와 같은 화면 위에 표시하기 위한 미리보기입니다.
  useEffect(() => {
    let cancelled = false;
    async function renderSelectedPdfPage() {
      if (!currentReport?.pdfUrl || !selected || !pdfCanvasRef.current) return;
      setRenderError('');
      try {
        const loadingTask = pdfjsLib.getDocument(currentReport.pdfUrl);
        const pdf = await loadingTask.promise;
        if (cancelled) return;
        const pageNumber = Math.min(Math.max(1, selected.page), pdf.numPages);
        const page = await pdf.getPage(pageNumber);
        const baseViewport = page.getViewport({ scale: 1 });
        const fitScale = Math.min(1.35, 1000 / baseViewport.width);
        const scale = fitScale * pdfZoom;
        const viewport = page.getViewport({ scale });
        const canvas = pdfCanvasRef.current;
        if (!canvas || cancelled) return;
        const context = canvas.getContext('2d');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const task = page.render({ canvasContext: context, viewport });
        pdfRenderTaskRef.current = task;
        await task.promise;
      } catch (error) {
        if (!cancelled && error?.name !== 'RenderingCancelledException') setRenderError(error?.message || 'PDF 페이지를 표시하지 못했습니다.');
      }
    }
    renderSelectedPdfPage();
    return () => {
      cancelled = true;
      try { pdfRenderTaskRef.current?.cancel(); } catch {}
    };
  }, [currentReport?.pdfUrl, selected?.page, pdfZoom]);


  function updateRegionGeometry(id, x, y, width, height) {
    setGridDetectionResult(null);
    setGridDetectionError('');
    setCellOcrResult(null);
    setSelectedCellPreview(null);
    setCellOcrError('');
    const nx = Math.max(0, Math.min(1, x));
    const ny = Math.max(0, Math.min(1, y));
    const nw = Math.max(0.005, Math.min(1 - nx, width));
    const nh = Math.max(0.005, Math.min(1 - ny, height));
    setTableRegions(prev => prev.map(region => region.id === id ? {
      ...region,
      x_normalized: nx,
      y_normalized: ny,
      width_normalized: nw,
      height_normalized: nh,
      x: Math.round(nx * (region.page_width || 1285)),
      y: Math.round(ny * (region.page_height || 1775)),
      width: Math.round(nw * (region.page_width || 1285)),
      height: Math.round(nh * (region.page_height || 1775)),
      manuallyEdited: true
    } : region));
  }

  function pointerPosition(event) {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return null;
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
    };
  }

  function startRegionPointer(event, region, mode = 'move', handle = '') {
    event.preventDefault();
    event.stopPropagation();
    const point = pointerPosition(event);
    if (!point) return;
    setSelectedRegionId(region.id);
    setRegionTool('select');
    dragStateRef.current = {
      pointerId: event.pointerId, id: region.id, mode, handle,
      startX: point.x, startY: point.y,
      original: {
        x: region.x_normalized, y: region.y_normalized,
        width: region.width_normalized, height: region.height_normalized
      }
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleOverlayPointerDown(event) {
    if (regionTool !== 'draw' || event.target !== event.currentTarget) return;
    event.preventDefault();
    const point = pointerPosition(event);
    if (!point) return;
    const id = `manual-${Date.now()}`;
    const newRegion = {
      id, x: 0, y: 0, width: 0, height: 0,
      x_normalized: point.x, y_normalized: point.y,
      width_normalized: 0.005, height_normalized: 0.005,
      confidence: null, manuallyCreated: true
    };
    setTableRegions(prev => [...prev, newRegion]);
    setSelectedRegionId(id);
    dragStateRef.current = {
      pointerId: event.pointerId, id, mode: 'draw', handle: '',
      startX: point.x, startY: point.y,
      original: { x: point.x, y: point.y, width: 0.005, height: 0.005 }
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleOverlayPointerMove(event) {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = pointerPosition(event);
    if (!point) return;
    const dx = point.x - drag.startX;
    const dy = point.y - drag.startY;
    const o = drag.original;
    if (drag.mode === 'move') {
      updateRegionGeometry(drag.id, o.x + dx, o.y + dy, o.width, o.height);
      return;
    }
    let left = o.x, top = o.y, right = o.x + o.width, bottom = o.y + o.height;
    const h = drag.handle;
    if (drag.mode === 'draw' || h.includes('e')) right = Math.max(left + 0.005, Math.min(1, o.x + dx + (drag.mode === 'draw' ? 0 : o.width)));
    if (drag.mode === 'draw' || h.includes('s')) bottom = Math.max(top + 0.005, Math.min(1, o.y + dy + (drag.mode === 'draw' ? 0 : o.height)));
    if (h.includes('w')) left = Math.max(0, Math.min(right - 0.005, o.x + dx));
    if (h.includes('n')) top = Math.max(0, Math.min(bottom - 0.005, o.y + dy));
    if (drag.mode === 'draw') {
      left = Math.min(o.x, point.x); top = Math.min(o.y, point.y);
      right = Math.max(o.x, point.x); bottom = Math.max(o.y, point.y);
    }
    updateRegionGeometry(drag.id, left, top, right - left, bottom - top);
  }

  function finishOverlayPointer(event) {
    if (dragStateRef.current?.pointerId === event.pointerId) dragStateRef.current = null;
  }


  function previewSelectedRegion() {
    const region = tableRegions.find(item => item.id === selectedRegionId);
    const pageCanvas = pdfCanvasRef.current;
    if (!region || !pageCanvas) {
      setCropPreviewError('먼저 표 영역을 선택해 주세요.');
      setCropPreviewUrl('');
      return;
    }
    const sx = Math.max(0, Math.floor(region.x_normalized * pageCanvas.width));
    const sy = Math.max(0, Math.floor(region.y_normalized * pageCanvas.height));
    const sw = Math.min(pageCanvas.width - sx, Math.ceil(region.width_normalized * pageCanvas.width));
    const sh = Math.min(pageCanvas.height - sy, Math.ceil(region.height_normalized * pageCanvas.height));
    if (sw < 2 || sh < 2) {
      setCropPreviewError('선택한 영역의 크기가 너무 작습니다. 영역을 다시 조정해 주세요.');
      setCropPreviewUrl('');
      return;
    }
    try {
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = sw;
      cropCanvas.height = sh;
      const context = cropCanvas.getContext('2d');
      if (!context) throw new Error('이미지 미리보기를 생성할 수 없습니다.');
      context.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
      setCropPreviewUrl(cropCanvas.toDataURL('image/png'));
      setCropPreviewError('');
    } catch (error) {
      setCropPreviewError(error?.message || '영역 이미지 생성에 실패했습니다.');
      setCropPreviewUrl('');
    }
  }



  async function detectSelectedRegionGrid() {
    const region = tableRegions.find(item => item.id === selectedRegionId);
    const pageCanvas = pdfCanvasRef.current;
    if (!region || !pageCanvas) {
      setGridDetectionError('먼저 분석할 표 영역을 선택해 주세요.');
      return;
    }
    if (!confirmedRegionIds.includes(region.id)) {
      setGridDetectionError('먼저 영역 확인 완료를 눌러 표 영역을 확정해 주세요.');
      return;
    }

    const sx = Math.max(0, Math.floor(region.x_normalized * pageCanvas.width));
    const sy = Math.max(0, Math.floor(region.y_normalized * pageCanvas.height));
    const sw = Math.min(pageCanvas.width - sx, Math.ceil(region.width_normalized * pageCanvas.width));
    const sh = Math.min(pageCanvas.height - sy, Math.ceil(region.height_normalized * pageCanvas.height));
    if (sw < 2 || sh < 2) {
      setGridDetectionError('선택한 영역의 크기가 너무 작습니다.');
      return;
    }

    setGridDetectionLoading(true);
    setGridDetectionError('');
    setGridDetectionResult(null);
    try {
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = sw;
      cropCanvas.height = sh;
      const context = cropCanvas.getContext('2d');
      if (!context) throw new Error('표 이미지를 생성할 수 없습니다.');
      context.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
      setCropPreviewUrl(cropCanvas.toDataURL('image/png'));

      const blob = await new Promise((resolve, reject) => {
        cropCanvas.toBlob(value => value ? resolve(value) : reject(new Error('표 이미지 변환에 실패했습니다.')), 'image/png');
      });
      const formData = new FormData();
      formData.append('file', blob, `page-${selected.page}-region-${region.id}-grid.png`);
      const response = await fetch(`${OCR_API}/api/table/grid`, { method: 'POST', body: formData });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.detail || `표 구조 분석 서버 오류 (${response.status})`);
      setGridDetectionResult(payload);
    } catch (error) {
      setGridDetectionError(error?.message || '표 행·열 분석에 실패했습니다. OCR 서버 상태를 확인해 주세요.');
    } finally {
      setGridDetectionLoading(false);
    }
  }

  async function runCellByCellOcr() {
    const region = tableRegions.find(item => item.id === selectedRegionId);
    if (!region || !gridDetectionResult) {
      setCellOcrError('먼저 표 영역의 행·열 분석을 실행해 주세요.');
      return;
    }
    if (!confirmedRegionIds.includes(region.id)) {
      setCellOcrError('먼저 표 영역을 확정해 주세요.');
      return;
    }
    if (!currentReport?.pdfUrl) {
      setCellOcrError('원본 PDF 파일을 찾을 수 없습니다. PDF를 다시 등록해 주세요.');
      return;
    }

    setCellOcrLoading(true);
    setCellOcrError('');
    setCellOcrResult(null);
    try {
      // 화면 캔버스의 저해상도 이미지를 보내지 않고 원본 PDF를 서버로 전송합니다.
      const pdfResponse = await fetch(currentReport.pdfUrl);
      if (!pdfResponse.ok) throw new Error('원본 PDF 파일을 읽지 못했습니다.');
      const pdfBlob = await pdfResponse.blob();

      // 현재 표 영역 좌표는 PDF 페이지 기준 정규화 좌표이므로 DPI가 달라져도 그대로 적용할 수 있습니다.
      const normalizedRows = gridDetectionResult.row_boundaries.map(value => value / gridDetectionResult.image_height);
      const normalizedColumns = gridDetectionResult.column_boundaries.map(value => value / gridDetectionResult.image_width);
      const formData = new FormData();
      formData.append('file', pdfBlob, currentReport.fileName || 'report.pdf');
      formData.append('page_number', String(selected.page));
      formData.append('region_x', String(region.x_normalized));
      formData.append('region_y', String(region.y_normalized));
      formData.append('region_width', String(region.width_normalized));
      formData.append('region_height', String(region.height_normalized));
      formData.append('row_boundaries_normalized', JSON.stringify(normalizedRows));
      formData.append('column_boundaries_normalized', JSON.stringify(normalizedColumns));
      formData.append('dpi', '400');

      const response = await fetch(`${OCR_API}/api/table/ocr-cells-from-pdf`, { method: 'POST', body: formData });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.detail || `고해상도 셀 OCR 서버 오류 (${response.status})`);
      setCellOcrResult(payload);
    } catch (error) {
      setCellOcrError(error?.message || '고해상도 셀 OCR에 실패했습니다. OCR 서버 상태를 확인해 주세요.');
    } finally {
      setCellOcrLoading(false);
    }
  }

  async function runSelectedRegionOcr() {
    const region = tableRegions.find(item => item.id === selectedRegionId);
    const pageCanvas = pdfCanvasRef.current;
    if (!region || !pageCanvas) {
      setRegionOcrError('먼저 OCR을 실행할 표 영역을 선택해 주세요.');
      return;
    }
    if (!confirmedRegionIds.includes(region.id)) {
      setRegionOcrError('먼저 영역 확인 완료를 눌러 선택한 표 영역을 확정해 주세요.');
      return;
    }

    const sx = Math.max(0, Math.floor(region.x_normalized * pageCanvas.width));
    const sy = Math.max(0, Math.floor(region.y_normalized * pageCanvas.height));
    const sw = Math.min(pageCanvas.width - sx, Math.ceil(region.width_normalized * pageCanvas.width));
    const sh = Math.min(pageCanvas.height - sy, Math.ceil(region.height_normalized * pageCanvas.height));
    if (sw < 2 || sh < 2) {
      setRegionOcrError('선택한 영역의 크기가 너무 작습니다. 영역을 다시 조정해 주세요.');
      return;
    }

    setRegionOcrLoading(true);
    setRegionOcrError('');
    setRegionOcrResult(null);
    try {
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = sw;
      cropCanvas.height = sh;
      const context = cropCanvas.getContext('2d');
      if (!context) throw new Error('표 이미지를 생성할 수 없습니다.');
      context.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

      const blob = await new Promise((resolve, reject) => {
        cropCanvas.toBlob(value => value ? resolve(value) : reject(new Error('표 이미지 변환에 실패했습니다.')), 'image/png');
      });
      const formData = new FormData();
      formData.append('file', blob, `page-${selected.page}-region-${region.id}.png`);
      formData.append('page_number', String(selected.page));
      formData.append('region_id', String(region.id));

      const response = await fetch(`${OCR_API}/api/ocr/region`, { method: 'POST', body: formData });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.detail || `표 OCR 서버 오류 (${response.status})`);
      setRegionOcrResult(payload);
      setCropPreviewUrl(cropCanvas.toDataURL('image/png'));
    } catch (error) {
      setRegionOcrError(error?.message || '표 영역 OCR에 실패했습니다. OCR 서버 상태를 확인해 주세요.');
    } finally {
      setRegionOcrLoading(false);
    }
  }


  function saveChronologyRecord() {
    const first = chronologyValue.trim();
    const textValue = chronologyTextValue.trim();
    const second = chronologySecondValue.trim();
    const uncertainty = chronologyUncertainty.trim();

    // 문자형 연대값을 입력했다면 숫자형 연대값과 연결 방식은 필수가 아닙니다.
    if (!textValue && !first) {
      setChronologyError('문자형 연대값 또는 첫 번째 숫자형 연대값을 입력해 주세요.');
      return;
    }
    if (!textValue && (chronologyRelation === 'to' || chronologyRelation === 'or') && !second) {
      setChronologyError('두 번째 연대값을 입력해 주세요.');
      return;
    }

    let formatted = textValue;
    if (!textValue) {
      formatted = first;
      if (chronologyRelation === '±') {
        if (uncertainty) formatted += ` ± ${uncertainty}`;
      } else {
        formatted += ` ${chronologyRelation} ${second}`;
      }
      if (chronologyUnit !== '없음') formatted += ` ${chronologyUnit}`;
    }

    // 검토한 연대값을 실제 OCR 표의 선택 셀에도 반영합니다.
    if (selectedCellPreview && Number.isInteger(selectedCellPreview.rowIndex) && Number.isInteger(selectedCellPreview.columnIndex)) {
      const { rowIndex, columnIndex } = selectedCellPreview;
      setCellOcrResult(current => {
        if (!current?.rows?.[rowIndex]?.[columnIndex]) return current;
        const updatedRows = current.rows.map((row, ri) =>
          ri !== rowIndex ? row : row.map((cell, ci) =>
            ci !== columnIndex ? cell : {
              ...cell,
              text: formatted,
              manuallyEdited: true,
              reviewedChronology: true
            }
          )
        );
        return { ...current, rows: updatedRows };
      });
      setSelectedCellPreview(current => current ? {
        ...current,
        text: formatted,
        manuallyEdited: true,
        reviewedChronology: true
      } : current);
    }

    const record = {
      id: `date-${Date.now()}`,
      sourceText: chronologySourceText.trim(),
      value: textValue || first,
      textValue,
      uncertainty: chronologyRelation === '±' ? uncertainty : '',
      relation: chronologyRelation,
      secondValue: chronologyRelation === '±' ? '' : second,
      unit: chronologyUnit,
      formatted,
      page: selected?.page ?? null,
      cell: selectedCellPreview ? `R${selectedCellPreview.row} C${selectedCellPreview.column}` : '',
      reviewed: true
    };
    // 같은 페이지·셀의 연대 정보를 다시 저장하면 중복 행을 만들지 않고 갱신합니다.
    setChronologyRecords(current => [
      record,
      ...current.filter(item => !(item.page === record.page && item.cell === record.cell))
    ]);
    setChronologyError('');
  }

  function deleteSelectedRegion() {
    if (selectedRegionId === null) return;
    setTableRegions(prev => prev.filter(region => region.id !== selectedRegionId));
    setConfirmedRegionIds(prev => prev.filter(id => id !== selectedRegionId));
    setSelectedRegionId(null);
  }

  function startWorkspaceResize(event) {
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    resizeWorkspace(event);
  }

  function resizeWorkspace(event) {
    const bounds = workspaceRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0) return;
    const nextPercent = ((event.clientX - bounds.left) / bounds.width) * 100;
    setViewerSplitPercent(Math.max(30, Math.min(78, nextPercent)));
  }

  function confirmSelectedRegions() {
    if (!tableRegions.length) {
      setTableDetectionError('확정할 표 영역이 없습니다.');
      return;
    }
    setConfirmedRegionIds(tableRegions.map(region => region.id));
    setStatus(`표 후보 ${tableRegions.length}개 영역을 확인 완료로 표시했습니다. OCR 추출은 다음 단계에서 연결할 예정입니다.`);
  }

  async function detectTableRegions() {
    if (!currentReport?.pdfUrl) {
      setTableDetectionError('등록된 PDF 원문을 찾을 수 없습니다.');
      return;
    }
    setTableDetectionLoading(true);
    setTableDetectionError('');
    setTableRegions([]);
    setSelectedRegionId(null);
    setConfirmedRegionIds([]);
    setRegionOcrResult(null);
    setRegionOcrError('');
    setGridDetectionResult(null);
    setGridDetectionError('');
    setCellOcrResult(null);
    setSelectedCellPreview(null);
    setCellOcrError('');
    try {
      const pdfResponse = await fetch(currentReport.pdfUrl);
      if (!pdfResponse.ok) throw new Error('등록된 PDF 파일을 읽지 못했습니다.');
      const pdfBlob = await pdfResponse.blob();
      const formData = new FormData();
      formData.append('file', pdfBlob, currentReport.fileName || 'report.pdf');
      formData.append('page_number', String(selected.page));
      const response = await fetch(`${OCR_API}/api/table/detect`, { method: 'POST', body: formData });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.detail || `표 검출 서버 오류 (${response.status})`);
      const detectedRegions = Array.isArray(payload.regions) ? payload.regions.map(region => ({ ...region, page_width: payload.page_width, page_height: payload.page_height })) : [];
      setTableRegions(detectedRegions);
      setConfirmedRegionIds([]);
      setSelectedRegionId(detectedRegions[0]?.id ?? null);
      if (!payload.regions?.length) setTableDetectionError('표 후보 영역을 찾지 못했습니다. 다른 페이지로 다시 시도해 주세요.');
    } catch (error) {
      setTableDetectionError(error?.message || '표 영역 검출에 실패했습니다. OCR 서버 상태를 확인해 주세요.');
    } finally {
      setTableDetectionLoading(false);
    }
  }

  const results = useMemo(() => {
    const q = query.trim();
    const hasFilters = period !== '전체 시대' || region !== '전체 지역';
    if (!q && !hasFilters) return [];
    let rows = [];
    reports.forEach(report => {
      const titleMatch = q ? containsQuery(report.title, q) : true;
      if (activeTab === '전체' || activeTab === '보고서') {
        if (titleMatch || (activeTab === '보고서' && !report.sourceType)) {
          rows.push({ report, page: null, snippet: report.title, kind: '보고서', score: titleMatch ? 3 : 0 });
        }
      }
      if (q && activeTab !== '보고서') {
        report.pages.forEach(p => {
          if (containsQuery(p.searchText || p.text, q)) {
            const searchable = compactForSearch(p.searchText || p.text);
            const needle = compactForSearch(q);
            const score = needle ? Math.max(1, searchable.split(needle).length - 1) : 0;
            rows.push({ report, page: p.page, snippet: p.text, kind: classify(p.text), score });
          }
        });
      }
    });
    if (activeTab === '유구') rows = rows.filter(r => /주거지|수혈|구상유구|고상건물지|노지|기둥구멍/.test(r.snippet));
    if (activeTab === '유물') rows = rows.filter(r => /토기|석촉|석도|유물/.test(r.snippet));
    if (activeTab === '사진·도면') rows = rows.filter(r => /사진|도면|도판|평면도|단면도/.test(r.snippet));
    if (activeTab === '본문 내용') rows = rows.filter(r => r.page !== null);
    if (period !== '전체 시대') rows = rows.filter(r => r.report.period === period);
    if (region !== '전체 지역') {
      const regionAliases = {
        '서울·경기': ['서울', '경기'],
        '강원': ['강원'],
        '충청': ['충청'],
        '전라': ['전라'],
        '경상': ['경상'],
        '제주': ['제주']
      };
      const aliases = regionAliases[region] || [region];
      rows = rows.filter(r => aliases.some(alias => String(r.report.region || '').includes(alias)));
    }
    if (sort === '발간연도순') rows.sort((a,b) => Number(b.report.year || 0) - Number(a.report.year || 0));
    else rows.sort((a,b) => b.score - a.score);
    return rows;
  }, [reports, query, activeTab, period, region, sort]);

  function classify(text) {
    if (/주거지|수혈|노지|기둥구멍|구상유구/.test(text)) return '유구';
    if (/토기|석촉|석도|유물/.test(text)) return '유물';
    if (/사진|도면|도판|평면도|단면도/.test(text)) return '사진·도면';
    return '본문';
  }

  function runSearch(value = query) {
    setShowSavedMaterials(false);
    setQuery(value);
    if (value.trim()) setRecent(prev => [value.trim(), ...prev.filter(x => x !== value.trim())].slice(0, 20));
    setSelected(null);
  }


  function buildVersionChangeDetails(previousVersion, currentSnapshot, currentPage) {
    const details = [];
    const previousPages = previousVersion?.pages || [];
    const currentPages = currentSnapshot.pages || [];
    const previousByPage = new Map(previousPages.map(item => [item.page, item]));
    currentPages.forEach(item => {
      const before = previousByPage.get(item.page);
      if (!before) {
        details.push({ page: item.page, category: '본문 텍스트', target: '페이지 추출', before: '없음', after: `${(item.text || '').length}자 추출` });
      } else if ((before.text || '') !== (item.text || '')) {
        details.push({ page: item.page, category: '본문 텍스트', target: '추출 내용 변경', before: (before.text || '').slice(0, 240), after: (item.text || '').slice(0, 240) });
      }
    });

    const beforeAnalysis = previousVersion?.analysisState || {};
    const afterAnalysis = currentSnapshot.analysisState || {};
    const beforeCells = beforeAnalysis.cellOcrResult?.rows || [];
    const afterCells = afterAnalysis.cellOcrResult?.rows || [];
    afterCells.forEach((row, rowIndex) => row.forEach((cell, columnIndex) => {
      const oldCell = beforeCells[rowIndex]?.[columnIndex];
      const oldText = oldCell?.text || '';
      const newText = cell?.text || '';
      if (oldText !== newText) {
        details.push({
          page: currentPage,
          category: '셀 OCR',
          target: `R${rowIndex + 1} C${columnIndex + 1}`,
          before: oldText || '(이전 값 없음)',
          after: newText || '(내용 삭제)'
        });
      }
    }));

    const beforeDates = beforeAnalysis.chronologyRecords || [];
    const afterDates = afterAnalysis.chronologyRecords || [];
    const beforeDateMap = new Map(beforeDates.map(item => [`${item.page}|${item.cell}`, item]));
    afterDates.forEach(item => {
      const key = `${item.page}|${item.cell}`;
      const oldItem = beforeDateMap.get(key);
      if (!oldItem || oldItem.formatted !== item.formatted || oldItem.sourceText !== item.sourceText) {
        details.push({
          page: item.page || currentPage,
          category: '연대 정보',
          target: item.cell || '연대 기록',
          before: oldItem?.formatted || '(이전 기록 없음)',
          after: item.formatted || item.sourceText || '(내용 없음)'
        });
      }
    });

    const beforeRegions = beforeAnalysis.tableRegions || [];
    const afterRegions = afterAnalysis.tableRegions || [];
    if (JSON.stringify(beforeRegions) !== JSON.stringify(afterRegions)) {
      details.push({
        page: currentPage,
        category: '표 영역',
        target: '검출·편집 영역',
        before: `${beforeRegions.length}개 영역`,
        after: `${afterRegions.length}개 영역`
      });
    }
    if (JSON.stringify(beforeAnalysis.confirmedRegionIds || []) !== JSON.stringify(afterAnalysis.confirmedRegionIds || [])) {
      details.push({
        page: currentPage,
        category: '표 영역 확인',
        target: '확정 상태',
        before: `${(beforeAnalysis.confirmedRegionIds || []).length}개 확정`,
        after: `${(afterAnalysis.confirmedRegionIds || []).length}개 확정`
      });
    }
    if (JSON.stringify(beforeAnalysis.gridDetectionResult || null) !== JSON.stringify(afterAnalysis.gridDetectionResult || null)) {
      details.push({
        page: currentPage,
        category: '표 구조 분석',
        target: '행·열 검출 결과',
        before: beforeAnalysis.gridDetectionResult ? '기존 분석 결과 있음' : '없음',
        after: afterAnalysis.gridDetectionResult ? '새 분석 결과 저장' : '분석 결과 없음'
      });
    }
    if (JSON.stringify(beforeAnalysis.regionOcrResult || null) !== JSON.stringify(afterAnalysis.regionOcrResult || null)) {
      details.push({
        page: currentPage,
        category: '영역 OCR',
        target: '선택 영역 OCR 결과',
        before: beforeAnalysis.regionOcrResult?.text || '(이전 결과 없음)',
        after: afterAnalysis.regionOcrResult?.text || '(결과 없음)'
      });
    }
    if (!previousVersion) {
      details.unshift({
        page: currentPage,
        category: '최초 등록',
        target: '보고서 원본 및 추출 자료',
        before: '저장 이력 없음',
        after: `PDF ${currentSnapshot.pages.length}페이지 · 원본 PDF 및 추출 자료 보관`
      });
    }
    if (!details.length) {
      details.push({
        page: currentPage,
        category: '저장 기록',
        target: '보고서 상태 스냅샷',
        before: '직전 저장 버전',
        after: '현재 상태 저장 (감지된 항목별 차이 없음)'
      });
    }
    return details;
  }

  async function saveCurrentReport(reportOverride = null) {
    const report = reportOverride || currentReport;
    if (!report || report.sourceType !== 'uploaded') {
      setStatus('저장할 업로드 보고서를 먼저 열어 주세요.');
      return;
    }
    setSavingReport(true);
    try {
      const existing = await getSavedReports();
      const previous = existing.find(item => item.id === report.id);
      const fileBlob = report.originalFile || previous?.fileBlob || null;
      if (!fileBlob) {
        throw new Error('원본 PDF 파일을 찾을 수 없습니다. PDF를 다시 업로드해 주세요.');
      }

      const analysisState = {
        tableRegions,
        selectedRegionId,
        confirmedRegionIds,
        regionOcrResult,
        gridDetectionResult,
        cropPreviewUrl,
        cellOcrResult,
        chronologyRecords,
        activeAnalysisTab,
        regionTool,
        pdfZoom,
        viewerSplitPercent,
        page: selected?.page || 1
      };
      const now = new Date().toISOString();
      const versionNumber = (previous?.versions || []).reduce((max, item) => Math.max(max, item.number || 0), 0) + 1;
      const changeParts = [];
      const manuallyEditedCells = (cellOcrResult?.rows || []).flat().filter(cell => cell?.manuallyEdited).length;
      if (tableRegions?.length) changeParts.push(`표 영역 ${tableRegions.length}개`);
      if (gridDetectionResult) changeParts.push('행·열 구조 분석');
      if (regionOcrResult) changeParts.push('영역 OCR 결과');
      if (cellOcrResult?.rows?.length) changeParts.push(`셀 OCR ${manuallyEditedCells ? `직접 수정 ${manuallyEditedCells}개` : '결과 포함'}`);
      if (chronologyRecords?.length) changeParts.push(`연대 정보 검토 ${chronologyRecords.length}건`);
      const summary = `PDF ${selected?.page || 1}페이지${changeParts.length ? ` · ${changeParts.join(' · ')}` : ' · 보고서 및 추출 내용 저장'}`;

      const snapshotBase = {
        id: `v${versionNumber}-${Date.now()}`,
        number: versionNumber,
        savedAt: now,
        page: selected?.page || 1,
        summary,
        pages: report.pages || [],
        extraction: report.extraction || null,
        analysisState,
        fileBlob
      };
      const previousVersion = (previous?.versions || []).reduce((latest, item) =>
        !latest || (item.number || 0) > (latest.number || 0) ? item : latest, null);
      const snapshot = {
        ...snapshotBase,
        changeDetails: buildVersionChangeDetails(previousVersion, snapshotBase, selected?.page || 1)
      };
      const archiveNumber = previous?.archiveNumber || (existing.reduce((max, item) => Math.max(max, item.archiveNumber || 0), 0) + 1);
      const versions = [...(previous?.versions || []), snapshot];
      const record = {
        id: report.id,
        archiveNumber,
        title: report.title,
        institution: report.institution,
        year: report.year,
        region: report.region,
        period: report.period,
        fileName: report.fileName,
        pageCount: report.pageCount,
        pages: snapshot.pages,
        extraction: snapshot.extraction,
        analysisState,
        draftState: {
          page: selected?.page || 1,
          analysisState,
          updatedAt: now
        },
        fileBlob,
        versions,
        activeVersionId: snapshot.id,
        savedAt: now
      };
      await putSavedReport(record);
      const pdfUrl = report.pdfUrl || URL.createObjectURL(fileBlob);
      const savedItem = { ...report, ...record, pdfUrl, sourceType: 'uploaded', saved: true };
      setSavedReports(current => [savedItem, ...current.filter(item => item.id !== report.id)].sort((a,b) => (a.archiveNumber || 999999) - (b.archiveNumber || 999999)));
      setReports(current => current.map(item => item.id === report.id ? savedItem : item));
      setShowVersionHistory(false);
      setStatus(`자료 ${archiveNumber}번을 V${versionNumber} 버전으로 저장했습니다.`);
    } catch (error) {
      setStatus(error?.message || '보고서를 저장하지 못했습니다.');
    } finally {
      setSavingReport(false);
    }
  }

  async function rollbackToVersion(report, version) {
    if (!report || !version || rollingBack) return;
    setRollingBack(true);
    try {
      const existing = await getSavedReports();
      const stored = existing.find(item => item.id === report.id);
      if (!stored) throw new Error('저장된 보고서 정보를 찾을 수 없습니다.');
      const restoredRecord = {
        ...stored,
        pages: version.pages || [],
        extraction: version.extraction || null,
        analysisState: version.analysisState || {},
        activeVersionId: version.id,
        draftState: {
          page: version.page || 1,
          analysisState: version.analysisState || {},
          updatedAt: new Date().toISOString()
        }
      };
      await putSavedReport(restoredRecord);
      const refreshed = {
        ...report,
        ...restoredRecord,
        pdfUrl: report.pdfUrl || URL.createObjectURL(stored.fileBlob),
        sourceType: 'uploaded',
        saved: true
      };
      setSavedReports(current => current.map(item => item.id === report.id ? refreshed : item));
      setReports(current => current.map(item => item.id === report.id ? refreshed : item));
      setSelected({ reportId: report.id, page: Math.max(1, Math.min(version.page || 1, report.pageCount || 1)), snippet: version.pages?.[(version.page || 1) - 1]?.text || '' });
      setPdfUrl(refreshed.pdfUrl);
      setPdfName(report.fileName || '');
      const analysis = version.analysisState || {};
      setTableRegions(analysis.tableRegions || []);
      setSelectedRegionId(analysis.selectedRegionId ?? null);
      setConfirmedRegionIds(analysis.confirmedRegionIds || []);
      setRegionOcrResult(analysis.regionOcrResult || null);
      setGridDetectionResult(analysis.gridDetectionResult || null);
      setCropPreviewUrl(analysis.cropPreviewUrl || '');
      setCellOcrResult(analysis.cellOcrResult || null);
      setChronologyRecords(analysis.chronologyRecords || []);
      setActiveAnalysisTab(analysis.activeAnalysisTab || (analysis.cellOcrResult ? 'ocr' : analysis.gridDetectionResult ? 'grid' : 'region'));
      setRegionTool(analysis.regionTool || 'select');
      setPdfZoom(analysis.pdfZoom ?? 1);
      setViewerSplitPercent(analysis.viewerSplitPercent ?? 58);
      setSelectedCellPreview(null);
      setChronologySourceText('');
      setChronologyValue('');
      setChronologyUncertainty('');
      setChronologySecondValue('');
      setChronologyError('');
      setShowVersionHistory(false);
      setStatus(`V${version.number} 버전으로 복원했습니다. 이후 저장은 새 버전으로 추가됩니다.`);
    } catch (error) {
      setStatus(error?.message || '이전 버전으로 복원하지 못했습니다.');
    } finally {
      setRollingBack(false);
    }
  }

  function openSavedReport(report) {
    setShowSavedMaterials(false);
    setShowVersionHistory(false);
    const activeVersion = (report.versions || []).find(item => item.id === report.activeVersionId);
    const analysis = report.draftState?.analysisState || activeVersion?.analysisState || report.analysisState || {};
    const restoredPage = Math.max(1, Math.min(
      Number(report.draftState?.page || activeVersion?.page || analysis.page || 1),
      report.pageCount || 1
    ));

    setPdfUrl(report.pdfUrl || null);
    setPdfName(report.fileName || '');
    setSelected({
      reportId: report.id,
      page: restoredPage,
      snippet: (activeVersion?.pages || report.pages || [])[restoredPage - 1]?.text || ''
    });
    setPageJump(String(restoredPage));
    setQuery('');

    if (activeVersion?.pages) {
      setReports(current => current.map(item => item.id === report.id
        ? { ...item, pages: activeVersion.pages, extraction: activeVersion.extraction }
        : item));
    }

    setTableRegions(analysis.tableRegions || []);
    setSelectedRegionId(analysis.selectedRegionId ?? null);
    setConfirmedRegionIds(analysis.confirmedRegionIds || []);
    setRegionOcrResult(analysis.regionOcrResult || null);
    setGridDetectionResult(analysis.gridDetectionResult || null);
    setCropPreviewUrl(analysis.cropPreviewUrl || '');
    setCellOcrResult(analysis.cellOcrResult || null);
    setChronologyRecords(analysis.chronologyRecords || []);
    setActiveAnalysisTab(analysis.activeAnalysisTab || (analysis.cellOcrResult ? 'ocr' : analysis.gridDetectionResult ? 'grid' : 'region'));
    setRegionTool(analysis.regionTool || 'select');
    setPdfZoom(analysis.pdfZoom ?? 1);
    setViewerSplitPercent(analysis.viewerSplitPercent ?? 58);
    setSelectedCellPreview(null);
    setChronologySourceText('');
    setChronologyValue('');
    setChronologyUncertainty('');
    setChronologyRelation('±');
    setChronologySecondValue('');
    setChronologyUnit('BP');
    setChronologyError('');
    setTableDetectionError('');
    setGridDetectionError('');
    setCellOcrError('');
    setCropPreviewUrl('');
    setCropPreviewError('');
    setStatus(`자료 #${report.archiveNumber || '—'}을 ${restoredPage}페이지에서 이어서 엽니다.`);
  }

  async function removeSavedReport(id) {
    try {
      await deleteSavedReport(id);
      setSavedReports(current => current.filter(item => item.id !== id));
      setStatus('저장한 자료 목록에서 삭제했습니다.');
    } catch (error) {
      setStatus(error?.message || '자료를 삭제하지 못했습니다.');
    }
  }

  async function handleUpload(file) {
    if (!file || (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf'))) {
      setStatus('PDF 파일만 등록할 수 있어요.');
      return;
    }
    setComparisonFile(file);
    setComparisonResults(null);
    setComparisonError('');
    setUploading(true);
    setStatus('PDF 파일을 읽고 있어요.');
    setUploadProgress({ phase: '파일 확인', current: 0, total: 0, extractedPages: 0, emptyPages: 0, failedPages: 0, characters: 0, preview: '', completed: false });
    try {
      const buffer = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
      const total = pdf.numPages;
      const pages = [];
      let extractedPages = 0;
      let emptyPages = 0;
      let failedPages = 0;
      let characters = 0;
      let preview = '';
      let ocrPages = 0;
      let ocrMessage = '';
      setUploadProgress({ phase: '페이지별 텍스트 추출', current: 0, total, extractedPages, emptyPages, failedPages, characters, ocrPages, preview, completed: false });

      for (let n = 1; n <= total; n++) {
        let text = '';
        let pageError = '';
        try {
          const page = await pdf.getPage(n);
          const content = await page.getTextContent({ includeMarkedContent: false });
          text = extractPageText(content.items || []);
        } catch (pageException) {
          pageError = pageException?.message || '페이지 추출 오류';
          failedPages += 1;
        }
        const searchText = normalizeForSearch(text);
        const hasText = searchText.length > 0;
        if (hasText) {
          extractedPages += 1;
          characters += text.length;
          if (!preview) preview = text.slice(0, 420);
        } else if (!pageError) {
          emptyPages += 1;
        }
        // 텍스트가 없는 페이지와 실제 추출 오류 페이지를 구분해 기록합니다.
        pages.push({ page: n, text, searchText, hasText, characterCount: text.length, extractionError: pageError || null });
        setUploadProgress({ phase: '페이지별 텍스트 추출', current: n, total, extractedPages, emptyPages, failedPages, characters, ocrPages, preview, completed: false });
        // 브라우저가 진행률 UI를 다시 그릴 수 있도록 페이지마다 이벤트 루프에 양보합니다.
        await new Promise(resolve => setTimeout(resolve, 0));
      }

      // 사용자가 지정한 페이지와 유형에 따라 OCR을 실행합니다.
      const targetPage = Number(ocrPageNumber);
      if (!Number.isInteger(targetPage) || targetPage < 1 || targetPage > total) {
        throw new Error(`OCR 페이지 번호는 1부터 ${total} 사이의 정수여야 합니다.`);
      }

      setUploadProgress({
        phase: `선택 페이지 OCR 처리 (${targetPage}페이지 · ${ocrPageType})`,
        current: total,
        total,
        extractedPages,
        emptyPages,
        failedPages,
        characters,
        ocrPages,
        preview,
        completed: false
      });

      try {
        const formData = new FormData();
        formData.append('file', file, file.name);
        formData.append('page_number', String(targetPage));
        formData.append('page_type', ocrPageType);

        const response = await fetch(`${OCR_API}/api/ocr/page`, {
          method: 'POST',
          body: formData
        });
        const payload = await response.json();
        if (!response.ok) {
          throw new Error(payload.detail || `OCR 서버 오류 (${response.status})`);
        }

        const ocrText = String(payload.text || '').trim();
        const index = targetPage - 1;
        const previousPage = pages[index] || {
          page: targetPage,
          text: '',
          searchText: '',
          hasText: false,
          characterCount: 0,
          extractionError: null
        };
        const previousHadText = Boolean(previousPage.hasText);
        const previousLength = previousPage.characterCount || 0;

        if (ocrText) {
          pages[index] = {
            ...previousPage,
            text: ocrText,
            searchText: normalizeForSearch(ocrText),
            hasText: true,
            characterCount: ocrText.length,
            extractionMethod: 'ocr',
            ocrPageType: payload.page_type || ocrPageType,
            ocrPsm: payload.psm,
            ocrConfidence: payload.mean_confidence ?? null
          };

          if (!previousHadText) {
            extractedPages += 1;
            emptyPages = Math.max(0, emptyPages - 1);
          }
          characters += ocrText.length - previousLength;
          ocrPages = 1;
          preview = ocrText.slice(0, 420);
          ocrMessage = `${targetPage}페이지(${ocrPageType}) OCR 추출 성공 · PSM ${payload.psm}`;
        } else {
          ocrMessage = `${targetPage}페이지 OCR 결과가 비어 있습니다.`;
        }
      } catch (ocrError) {
        ocrMessage = `OCR 처리 실패: ${ocrError?.message || 'OCR 서버 상태를 확인해 주세요.'}`;
      }

      setUploadProgress({
        phase: 'OCR 처리 완료',
        current: total,
        total,
        extractedPages,
        emptyPages,
        failedPages,
        characters,
        ocrPages,
        ocrMessage,
        preview,
        completed: false
      });

      const url = URL.createObjectURL(file);
      const id = `uploaded-${Date.now()}`;
      const report = {
        id, title: uploadTitle.trim() || file.name.replace(/\.pdf$/i, ''),
        institution: uploadInstitution.trim() || '미입력', year: uploadYear || '미입력',
        region: uploadRegion.trim() || '미입력', period: uploadPeriod || '미입력',
        sourceType: 'uploaded', pdfUrl: url, originalFile: file, fileName: file.name, pageCount: total, pages,
        extraction: { extractedPages, emptyPages, failedPages, characters, ocrPages, ocrMessage, completedAt: new Date().toISOString() }
      };
      setReports(prev => [report, ...prev.filter(item => item.id !== id)]);
      setPdfUrl(url);
      setPdfName(file.name);
      setUploadTitle(''); setUploadInstitution(''); setUploadYear(''); setUploadRegion(''); setUploadPeriod('');
      setQuery(''); setActiveTab('전체');
      setSelected({ reportId: id, page: 1, snippet: pages[0]?.text || '첫 페이지에서 추출된 텍스트가 없습니다.' });
      setUploadProgress({ phase: '분석 완료', current: total, total, extractedPages, emptyPages, failedPages, characters, ocrPages, ocrMessage, preview, completed: true, reportId: id });
      setStatus(`분석 완료: ${total}페이지 중 ${extractedPages}페이지에서 텍스트를 추출했어요.`);
    } catch (e) {
      console.error(e);
      setUploadProgress(prev => ({ ...(prev || {}), phase: '처리 오류', completed: false, error: e?.message || '알 수 없는 오류' }));
      setStatus('PDF를 읽지 못했어요. 파일이 손상되었거나 암호가 설정되어 있는지 확인해 주세요.');
    } finally {
      setUploading(false);
    }
  }

  async function runOcrComparison() {
    if (!comparisonFile) {
      setComparisonError('비교할 PDF 파일을 찾을 수 없습니다. PDF를 다시 등록해 주세요.');
      return;
    }

    setComparing(true);
    setComparisonError('');
    setComparisonResults(null);

    try {
      const formData = new FormData();
      formData.append('file', comparisonFile, comparisonFile.name);
      formData.append('page_number', String(OCR_COMPARE_PAGE));

      const response = await fetch(`${OCR_API}/api/ocr/compare`, {
        method: 'POST',
        body: formData
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.detail || `OCR 비교 서버 오류 (${response.status})`);
      }
      if (!Array.isArray(payload.results) || payload.results.length === 0) {
        throw new Error('비교 결과가 비어 있습니다. 서버 응답을 확인해 주세요.');
      }
      setComparisonResults(payload);
    } catch (error) {
      setComparisonError(`OCR 비교 실패: ${error?.message || '서버 연결을 확인해 주세요.'}`);
    } finally {
      setComparing(false);
    }
  }

  function openResult(row) {
    setShowSavedMaterials(false);
    setShowVersionHistory(false);
    if (row.page === null) {
      setSelected({ reportId: row.report.id, page: 1, snippet: row.snippet });
    } else {
      setSelected({ reportId: row.report.id, page: row.page, snippet: row.snippet });
    }
    if (row.report.pdfUrl) { setPdfUrl(row.report.pdfUrl); setPdfName(row.report.fileName || 'PDF 원문'); }
  }

  function openDemoPdf(report) {
    setShowSavedMaterials(false);
    setShowVersionHistory(false);
    setSelected({ reportId: report.id, page: 1, snippet: '시연용 데이터에는 원본 PDF가 연결되어 있지 않습니다.' });
    setPdfUrl(null); setPdfName('가상 자료');
  }

  return <div className="app-shell">
    <aside className="sidebar">
      <div
        className="brand"
        role="button"
        tabIndex={0}
        title="발굴조사보고서 전문 검색 아카이브 - 홈으로 이동"
        onClick={goHome}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goHome(); } }}
        style={{
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          gap: 9,
          minWidth: 0,
          width: '100%',
          minHeight: 64,
          boxSizing: 'border-box',
          padding: '6px 2px 12px'
        }}
      >
        <img
          src="/archaeology-archive-mark.png"
          alt="발굴조사보고서 아카이브 심볼"
          style={{
            display: 'block',
            width: 40,
            height: 40,
            flex: '0 0 40px',
            objectFit: 'contain',
            alignSelf: 'center',
            transform: 'translateY(-4px)'
          }}
        />
        <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <strong style={{
            display: 'block',
            color: '#202b3a',
            fontSize: 13,
            fontWeight: 750,
            lineHeight: 1.4,
            letterSpacing: '-0.045em',
            wordBreak: 'keep-all'
          }}>
            발굴조사보고서<br />전문 검색 아카이브
          </strong>
          <small style={{
            display: 'block',
            color: '#7b8490',
            fontSize: 8,
            fontWeight: 650,
            letterSpacing: '0.09em',
            lineHeight: 1.3,
            whiteSpace: 'nowrap'
          }}>
            ARCHAEOLOGICAL ARCHIVE
          </small>
        </div>
      </div>
      <div className="side-section"><div className="side-heading">최근 검색 기록</div>{recent.length ? recent.map((item,i)=><button className="recent-item" key={i} onClick={()=>runSearch(item)}><span className="search-mini">⌕</span>{item}</button>) : <p className="muted small">검색 기록이 없습니다.</p>}</div>
      <nav className="side-nav">
        <button className={`nav-item ${!showSavedMaterials && !selected ? 'active' : ''}`} aria-pressed={!showSavedMaterials && !selected} onClick={()=>{setShowSavedMaterials(false);setSelected(null);setQuery('');setActiveTab('전체');}}><span>⌕</span>통합 검색</button>
        <button className={`nav-item ${showSavedMaterials ? 'active' : ''}`} aria-pressed={showSavedMaterials} onClick={()=>{setSelected(null);setShowSavedMaterials(value => !value);setQuery('');}}><span>☆</span>저장한 자료 <span style={{ marginLeft: 'auto', fontSize: 11, color: '#7b8490' }}>{savedReports.length}</span></button>
      </nav>
      <div className="side-section"><div className="side-heading">시대별 탐색</div>{ERA_OPTIONS.map(x=><button className="plain-side" key={x} aria-pressed={period === x} onClick={()=>{setShowSavedMaterials(false);setPeriod(period === x ? '전체 시대' : x);setActiveTab('전체');setSelected(null);}} style={{ fontWeight: period === x ? 700 : 400, color: period === x ? '#202b3a' : undefined, background: period === x ? '#eef2f6' : 'transparent', borderRadius: 6 }}>{x}</button>)}</div>
      <div className="side-section"><div className="side-heading">지역별 탐색</div>{REGION_OPTIONS.map(x=><button className="plain-side" key={x} aria-pressed={region === x} onClick={()=>{setShowSavedMaterials(false);setRegion(region === x ? '전체 지역' : x);setActiveTab('전체');setSelected(null);}} style={{ fontWeight: region === x ? 700 : 400, color: region === x ? '#202b3a' : undefined, background: region === x ? '#eef2f6' : 'transparent', borderRadius: 6 }}>{x}</button>)}</div>
      <div className="sidebar-bottom"><span className="status-dot"/> 프로토타입 v0.1</div>
    </aside>

    <main className="main-content">
      {showSavedMaterials ? <section style={{ maxWidth: 1100, margin: '0 auto', padding: '28px 24px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, marginBottom: 22 }}>
          <div><div className="eyebrow">PERSONAL LIBRARY</div><h1 style={{ margin: '6px 0' }}>저장한 자료</h1><p className="muted small">저장한 발굴조사보고서를 목록으로 관리하고 다시 열람할 수 있습니다.</p></div>
          <button className="secondary-btn" onClick={() => { setShowSavedMaterials(false); setSelected(null); }}>통합 검색으로 돌아가기</button>
        </div>
        {savedReports.length ? <div style={{ display: 'grid', gap: 10 }}>
          {savedReports.map(report => <article key={report.id} style={{ border: '1px solid #e2e8f0', borderRadius: 10, padding: 16, background: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
            <button type="button" onClick={() => openSavedReport(report)} style={{ flex: 1, minWidth: 0, textAlign: 'left', border: 0, background: 'transparent', cursor: 'pointer', padding: 0, color: 'inherit' }}>
              <strong style={{ display: 'block', fontSize: 15 }}><span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 25, height: 22, padding: '0 5px', marginRight: 8, borderRadius: 5, background: '#eef1f4', color: '#394553', fontSize: 12 }}>#{report.archiveNumber || '—'}</span>{report.title}</strong>
              <span className="muted small" style={{ display: 'block', marginTop: 4 }}>현재 버전: V{(report.versions || []).find(item => item.id === report.activeVersionId)?.number || (report.versions || []).length || 1}</span>
              <span className="muted small" style={{ display: 'block', marginTop: 6 }}>{report.institution || '기관 미입력'} · {report.year || '연도 미입력'} · {report.region || '지역 미입력'} · {report.period || '시대 미입력'}</span>
              <span className="muted small" style={{ display: 'block', marginTop: 4 }}>총 {report.pageCount || 0}페이지 · 저장일 {report.savedAt ? new Date(report.savedAt).toLocaleDateString('ko-KR') : '기록 없음'}</span>
            </button>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
              <button className="secondary-btn" onClick={() => openSavedReport(report)}>열기</button>
              <button className="secondary-btn" onClick={() => removeSavedReport(report.id)}>삭제</button>
            </div>
          </article>)}
        </div> : <div className="empty-state"><strong>아직 저장한 자료가 없습니다.</strong><p>보고서를 업로드한 뒤 저장 버튼을 눌러 자료를 보관하세요.</p></div>}
      </section> : <>
      <header className="topbar"><div className="breadcrumb">아카이브 <span>/</span> {selected ? '보고서 열람' : '통합 검색'}</div><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><button className="upload-btn" onClick={()=>{setUploadProgress(null);setStatus('');setShowUpload(true);}}>＋ PDF 등록</button></div></header>
      <div
        className="content-wrap"
        style={selected ? {
          width: '100%',
          maxWidth: 'none',
          marginLeft: 0,
          marginRight: 0,
          paddingLeft: 'clamp(16px, 2vw, 36px)',
          paddingRight: 'clamp(16px, 2vw, 36px)',
          paddingBottom: 104,
          boxSizing: 'border-box'
        } : undefined}
      >
        {!selected ? <>
          <div className="page-intro"><div className="eyebrow">ARCHAEOLOGICAL DOCUMENT SEARCH</div><h1>발굴조사보고서 전문 검색</h1><p>보고서의 제목뿐 아니라 본문 속 유구·유물·조사 내용을 검색하고 원문 페이지까지 확인하세요.</p></div>
          <form className="search-box" onSubmit={e=>{e.preventDefault();runSearch()}}><span className="search-icon">⌕</span><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="유적명, 유구, 유물 또는 본문 검색어 입력"/><button type="submit">검색</button></form>
          <div className="search-hints"><span>추천 검색어</span>{['주거지','무문토기편','석촉','평면도'].map(x=><button key={x} onClick={()=>runSearch(x)}>{x}</button>)}</div>
          <div className="result-toolbar"><div className="tabs">{tabs.map(t=><button key={t} className={activeTab===t?'tab active-tab':'tab'} onClick={()=>setActiveTab(t)}>{t}</button>)}</div><div className="filters">{filters.slice(0,2).map((f,i)=><select key={f} aria-label={f} value={i===0?period:region} onChange={e=>i===0?setPeriod(e.target.value):setRegion(e.target.value)}><option>{i===0?'전체 시대':'전체 지역'}</option>{(i===0?ERA_OPTIONS:REGION_OPTIONS).map(v=><option key={v} value={v}>{v}</option>)}</select>)}<select value={sort} onChange={e=>setSort(e.target.value)}><option>관련도순</option><option>발간연도순</option></select></div></div>
          <div className="results-heading"><div><strong>검색 결과</strong><span>{(query.trim() || period !== '전체 시대' || region !== '전체 지역')?`${results.length}건`:'검색어를 입력해 주세요'}</span></div><span className="small muted">실제 자료와 시연용 가상 자료가 구분되어 표시됩니다.</span></div>
          {!query.trim() && period === '전체 시대' && region === '전체 지역' ? <div className="empty-state"><div className="empty-icon">⌕</div><strong>검색어를 입력해 보세요</strong><p>보고서 본문에 포함된 단어도 검색할 수 있습니다.</p></div> : results.length===0 ? <div className="empty-state"><div className="empty-icon">⌕</div><strong>검색 결과가 없습니다</strong><p>다른 검색어나 필터를 사용해 보세요.</p></div> : <div className="result-list">{results.map((row,i)=><article className="result-card" key={`${row.report.id}-${row.page ?? 'title'}-${i}`}>
            <div className="result-topline"><span className={row.report.sourceType==='demo'?'source-badge demo':'source-badge real'}>{row.report.sourceType==='demo'?'시연용 가상 자료':'등록 PDF 자료'}</span><span className="kind-badge">{row.kind}</span></div>
            <h2>{row.report.title}</h2><div className="metadata">{row.report.institution} <i>·</i> {row.report.year} <i>·</i> {row.report.region} <i>·</i> {row.report.period}</div>
            <p className="snippet">{highlight(row.snippet,query)}</p>
            <div className="result-bottom"><span className="page-label">{row.page===null?'보고서 정보':`PDF ${row.page}페이지`}</span><button className="text-link" onClick={()=>row.report.sourceType==='demo'?openDemoPdf(row.report):openResult(row)}> {row.report.sourceType==='demo'?'자료 정보 보기':'원문 페이지 열기'} <span>→</span></button></div>
          </article>)}</div>}
          <div className="notice"><strong>자료 구분 안내</strong><p>‘시연용 가상 자료’는 검색 및 화면 기능 확인을 위해 만든 예시이며 실제 발굴조사 결과가 아닙니다. 직접 등록한 PDF는 해당 파일에서 추출한 텍스트를 검색합니다.</p></div>
        </> : <>
          <div className="detail-heading"><div><div className="eyebrow">DOCUMENT VIEWER</div><h1>{currentReport?.title}</h1><p>{currentReport?.institution} · {currentReport?.year} · {currentReport?.region}</p></div><span className={currentReport?.sourceType==='demo'?'source-badge demo':'source-badge real'}>{currentReport?.sourceType==='demo'?'시연용 가상 자료':'등록 PDF 자료'}</span></div>
          {currentReport?.sourceType === 'uploaded' && currentReport?.saved && <section style={{ margin: '12px 0 16px', padding: '10px 12px', border: '1px solid #e1e6ec', borderRadius: 9, background: '#fbfcfd' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, color: '#647181' }}>자료 번호</span>
                <strong style={{ fontSize: 13 }}>#{currentReport.archiveNumber}</strong>
                <span style={{ color: '#c1c8d0' }}>·</span>
                <span style={{ fontSize: 12, color: '#647181' }}>현재 버전</span>
                <strong style={{ fontSize: 13, color: '#263648' }}>V{(currentReport.versions || []).find(item => item.id === currentReport.activeVersionId)?.number || (currentReport.versions || []).length || 1}</strong>
              </div>
              <button type="button" className="secondary-btn" onClick={() => setShowVersionHistory(value => !value)} style={{ padding: '5px 9px', fontSize: 12 }}>
                {showVersionHistory ? '수정 이력 닫기' : `수정 이력 · ${(currentReport.versions || []).length}개`}
              </button>
            </div>
            {showVersionHistory && <div style={{ marginTop: 10, borderTop: '1px solid #e5e9ee', paddingTop: 9 }}>
              {(currentReport.versions || []).length ? <div style={{ display: 'grid', gap: 7 }}>
                {[...(currentReport.versions || [])].sort((a,b) => b.number - a.number).map(version => {
                  const active = version.id === currentReport.activeVersionId;
                  return <div key={version.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', padding: '8px 9px', borderRadius: 7, background: active ? '#edf3f8' : '#fff', border: '1px solid #e4e9ef' }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 12 }}>V{version.number}</strong>
                        {active && <span style={{ fontSize: 10, color: '#315b7a', fontWeight: 700 }}>현재 적용</span>}
                        <span className="muted small">{new Date(version.savedAt).toLocaleString('ko-KR')}</span>
                      </div>
                      <div className="muted small" style={{ marginTop: 3 }}>저장 기준 PDF {version.page || 1}페이지 · {version.summary || '수정 내용 저장'}</div>
                      <button
                        type="button"
                        className="secondary-btn"
                        onClick={() => setExpandedChangeDetailsId(current => current === version.id ? null : version.id)}
                        style={{ marginTop: 7, padding: '4px 8px', fontSize: 11 }}
                      >
                        {expandedChangeDetailsId === version.id ? '수정 내역 닫기' : '수정 내역 확인'}
                      </button>
                      {expandedChangeDetailsId === version.id && <div style={{ marginTop: 9, padding: 10, borderRadius: 7, background: '#fff', border: '1px solid #e4e9ef' }}>
                        <strong style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>V{version.number} 상세 수정 내역</strong>
                        {Array.isArray(version.changeDetails) && version.changeDetails.length ? <div style={{ display: 'grid', gap: 8 }}>
                          {version.changeDetails.map((detail, detailIndex) => <div key={`${version.id}-detail-${detailIndex}`} style={{ padding: '10px 0 12px', borderBottom: detailIndex === version.changeDetails.length - 1 ? 0 : '1px solid #e8edf2' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 9 }}>
                              <span style={{ padding: '4px 7px', borderRadius: 5, background: '#edf2f7', fontSize: 11, fontWeight: 700, color: '#334155' }}>PDF {detail.page || version.page || 1}페이지</span>
                              <span style={{ padding: '4px 7px', borderRadius: 5, background: '#f1f5f9', fontSize: 11, fontWeight: 600, color: '#475569' }}>{detail.category}</span>
                              <span style={{ fontSize: 12, color: '#475569', fontWeight: 600 }}>{detail.target}</span>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, alignItems: 'stretch' }}>
                              <div style={{ minWidth: 0, padding: '11px 12px', borderRadius: 8, border: '1px solid #e6cbd0', background: '#fff7f7' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 7 }}>
                                  <span style={{ display: 'inline-flex', width: 7, height: 7, borderRadius: 99, background: '#b45360' }} />
                                  <strong style={{ fontSize: 11, color: '#984653' }}>이전 내용</strong>
                                </div>
                                <div style={{ fontSize: 13, lineHeight: 1.65, fontWeight: 500, color: '#713b44', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minHeight: 24 }}>{detail.before || '(기록 없음)'}</div>
                              </div>
                              <div style={{ minWidth: 0, padding: '11px 12px', borderRadius: 8, border: '1px solid #c6dfd1', background: '#f2faf5' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 7 }}>
                                  <span style={{ display: 'inline-flex', width: 7, height: 7, borderRadius: 99, background: '#27845b' }} />
                                  <strong style={{ fontSize: 11, color: '#246b4b' }}>수정 후 내용</strong>
                                </div>
                                <div style={{ fontSize: 13, lineHeight: 1.65, fontWeight: 600, color: '#20583f', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minHeight: 24 }}>{detail.after || '(기록 없음)'}</div>
                              </div>
                            </div>
                          </div>)}
                        </div> : <p className="muted small" style={{ margin: 0 }}>이 버전은 상세 수정 내역 기록 기능이 적용되기 전에 저장되어 세부 변경사항을 확인할 수 없습니다. 다음 저장 버전부터 상세 내역이 기록됩니다.</p>}
                      </div>}
                    </div>
                    {!active && <button type="button" className="secondary-btn" disabled={rollingBack} onClick={() => rollbackToVersion(currentReport, version)} style={{ padding: '5px 9px', fontSize: 11, whiteSpace: 'nowrap' }}>{rollingBack ? '복원 중…' : `V${version.number}로 복원`}</button>}
                  </div>;
                })}
              </div> : <p className="muted small">저장된 수정 이력이 없습니다.</p>}
              <p className="muted small" style={{ margin: '8px 0 0' }}>이전 버전으로 복원해도 기존 버전은 보존됩니다. 복원 후 새로 저장하면 다음 버전 번호가 이어집니다.</p>
            </div>}
          </section>}
          <div className="viewer-toolbar"><span><strong>원문 열람</strong> <small>{selected.page}페이지 / {currentReport?.pageCount || '-'}페이지</small></span><div className="page-control" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'nowrap', minWidth: 0 }}><button aria-label="이전 페이지" onClick={()=>setSelected(s=>({...s,page:Math.max(1,s.page-1)}))} style={{ flex: '0 0 36px', width: 36, minWidth: 36 }}>−</button><input aria-label="이동할 페이지 번호" type="number" min="1" max={currentReport?.pageCount || 1} value={pageJump} onChange={e=>setPageJump(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')jumpToPage();}} style={{ boxSizing: 'border-box', width: 72, minWidth: 72, flex: '0 0 72px', textAlign: 'center' }} /><button type="button" onClick={jumpToPage} style={{ boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 64px', width: 64, minWidth: 64, height: 36, padding: '0 10px', whiteSpace: 'nowrap', wordBreak: 'keep-all', lineHeight: 1 }}>이동</button><button aria-label="다음 페이지" onClick={()=>setSelected(s=>({...s,page:Math.min(currentReport?.pageCount||999,s.page+1)}))} style={{ flex: '0 0 36px', width: 36, minWidth: 36 }}>＋</button></div></div>
          <div className="viewer-area" style={{ height: 'auto', maxHeight: 'none', overflow: 'visible' }}>{currentReport?.sourceType==='demo' ? <div className="pdf-placeholder"><div className="pdf-sheet"><div className="fake-line wide"/><div className="fake-line"/><div className="fake-line short"/><div className="fake-title">시연용 가상 자료</div><p>실제 PDF 원문이 연결되지 않은 예시 자료입니다.</p><div className="fake-line wide"/><div className="fake-line"/><div className="fake-line short"/><div className="fake-stamp">DEMO ONLY</div></div><p className="muted">이 보고서는 검색 및 화면 시연을 위한 가상 데이터입니다.</p></div> : currentReport?.pdfUrl ? <div style={{ padding: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
              <button className="primary-btn" onClick={detectTableRegions} disabled={tableDetectionLoading}>{tableDetectionLoading ? '표 영역 찾는 중…' : `${selected.page}페이지 표 영역 검출`}</button>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 8px', border: '1px solid #dbe2ea', borderRadius: 8, background: '#fff' }} aria-label="PDF 확대 축소">
                <span className="muted small" style={{ marginRight: 3 }}>확대/축소</span>
                <button type="button" className="secondary-btn" aria-label="PDF 축소" title="축소" onClick={() => setPdfZoom(value => Math.max(0.5, Math.round((value - 0.1) * 10) / 10))} disabled={pdfZoom <= 0.5} style={{ minWidth: 30, padding: '4px 8px' }}>−</button>
                <span style={{ minWidth: 48, textAlign: 'center', fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>{Math.round(pdfZoom * 100)}%</span>
                <button type="button" className="secondary-btn" aria-label="PDF 확대" title="확대" onClick={() => setPdfZoom(value => Math.min(2.5, Math.round((value + 0.1) * 10) / 10))} disabled={pdfZoom >= 2.5} style={{ minWidth: 30, padding: '4px 8px' }}>＋</button>
                <button type="button" className="secondary-btn" onClick={() => setPdfZoom(1)} disabled={pdfZoom === 1} style={{ padding: '4px 8px', whiteSpace: 'nowrap' }}>맞춤</button>
              </div>
              <button type="button" className="secondary-btn" onClick={() => setRegionTool(regionTool === 'draw' ? 'select' : 'draw')} disabled={!pdfCanvasRef.current} style={{ border: regionTool === 'draw' ? '2px solid #2563eb' : undefined }}>{regionTool === 'draw' ? '그리기 취소' : '영역 직접 추가'}</button>
              <button type="button" className="secondary-btn" onClick={deleteSelectedRegion} disabled={selectedRegionId === null}>선택 영역 삭제</button>
              <button type="button" className="primary-btn" onClick={confirmSelectedRegions} disabled={!tableRegions.length}>영역 확인 완료</button>
              <span className="muted small">{regionTool === 'draw' ? 'PDF 위에서 마우스를 드래그해 새 영역을 그리세요.' : '영역을 드래그해 이동하고 모서리 조절점을 움직여 크기를 바꾸세요.'}</span>
            </div>
            {tableDetectionError && <p className="status-message error-message">{tableDetectionError}</p>}
            {tableRegions.length > 0 && <div className="status-message">표 후보 {tableRegions.length}개 · 확인 완료 {confirmedRegionIds.length}개</div>}
            <div
              ref={workspaceRef}
              className="table-workspace"
              style={{
                display: 'grid',
                gridTemplateColumns: `minmax(0, ${viewerSplitPercent}fr) 12px minmax(330px, ${100 - viewerSplitPercent}fr)`,
                gap: 0,
                alignItems: 'start',
                width: '100%'
              }}
            >
              <section style={{ minWidth: 0, paddingRight: 7 }} aria-label="원본 PDF 작업 영역">
                <div style={{ maxHeight: '84vh', overflowY: 'auto', overflowX: 'auto', overscrollBehavior: 'contain', padding: '0 8px 12px', border: '1px solid #d1d5db', borderRadius: 8, background: '#e5e7eb' }} aria-label="PDF 페이지 스크롤 및 확대 영역"><div style={{ position: 'relative', width: `${pdfZoom * 100}%`, minWidth: pdfZoom < 1 ? '0' : '100%', maxWidth: 'none', margin: '0 auto', background: '#e5e7eb', lineHeight: 0 }}>
              <canvas ref={pdfCanvasRef} style={{ display: 'block', width: '100%', height: 'auto', background: '#fff' }} />
              <div ref={overlayRef} onPointerDown={handleOverlayPointerDown} onPointerMove={handleOverlayPointerMove} onPointerUp={finishOverlayPointer} onPointerCancel={finishOverlayPointer} style={{ position: 'absolute', inset: 0, touchAction: 'none', cursor: regionTool === 'draw' ? 'crosshair' : 'default' }}>
                {tableRegions.map(region => {
                  const active = selectedRegionId === region.id;
                  const confirmed = confirmedRegionIds.includes(region.id);
                  const handles = ['nw', 'ne', 'sw', 'se'];
                  return <div key={region.id} onPointerDown={event => startRegionPointer(event, region, 'move')} title={`표 후보 ${region.id} · 드래그하여 이동`} style={{ position: 'absolute', left: `${region.x_normalized * 100}%`, top: `${region.y_normalized * 100}%`, width: `${region.width_normalized * 100}%`, height: `${region.height_normalized * 100}%`, boxSizing: 'border-box', border: active ? '3px solid #dc2626' : confirmed ? '2px solid #16a34a' : '2px solid #2563eb', background: active ? 'rgba(220,38,38,0.06)' : 'rgba(37,99,235,0.035)', cursor: 'move', pointerEvents: regionTool === 'draw' ? 'none' : 'auto' }}>
                    {active && handles.map(handle => <span key={handle} onPointerDown={event => startRegionPointer(event, region, 'resize', handle)} style={{ position: 'absolute', width: 12, height: 12, borderRadius: 3, background: '#fff', border: '2px solid #dc2626', boxSizing: 'border-box', ...(handle.includes('n') ? { top: -7 } : { bottom: -7 }), ...(handle.includes('w') ? { left: -7 } : { right: -7 }), cursor: `${handle}-resize` }} />)}
                    {active && <span style={{ position: 'absolute', top: 2, left: 2, padding: '2px 5px', color: '#fff', background: '#dc2626', font: '11px sans-serif', lineHeight: 1.3, whiteSpace: 'nowrap' }}>선택 영역 {region.id}</span>}
                  </div>;
                })}
              </div>
                </div>
                </div>
                {renderError && <p className="status-message error-message">PDF 표시 오류: {renderError}</p>}
              </section>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="원문 열람과 표 분석 작업 영역 크기 조절"
                title="드래그하여 원문 열람 영역과 분석 영역의 너비를 조절하세요"
                onPointerDown={startWorkspaceResize}
                onPointerMove={event => {
                  if (event.buttons === 1) resizeWorkspace(event);
                }}
                style={{
                  alignSelf: 'stretch',
                  minHeight: '84vh',
                  cursor: 'col-resize',
                  touchAction: 'none',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  position: 'relative',
                  zIndex: 5,
                  userSelect: 'none'
                }}
              >
                <span style={{
                  display: 'block',
                  width: 4,
                  height: 64,
                  borderRadius: 8,
                  background: '#94a3b8',
                  boxShadow: '0 0 0 1px #e2e8f0'
                }} />
              </div>
              <section style={{ minWidth: 0, paddingLeft: 7, maxHeight: '84vh', overflowY: 'auto', paddingTop: 12, paddingBottom: 12, paddingRight: 12, border: '1px solid #d1d5db', borderRadius: 8, background: '#fff' }} aria-label="표 분석 결과 작업 영역">
                <div style={{ position: 'sticky', top: 0, zIndex: 3, background: '#fff', paddingBottom: 10, marginBottom: 10, borderBottom: '1px solid #e2e8f0' }}>
                  <strong style={{ display: 'block', marginBottom: 8 }}>표 분석 작업</strong>
                  <div role="tablist" aria-label="분석 단계 바로가기" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 5 }}>
                    {[
                      ['region', '1. 영역'],
                      ['grid', '2. 행·열'],
                      ['ocr', '3. 셀 OCR'],
                    ].map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={activeAnalysisTab === key} onClick={() => {
                      setActiveAnalysisTab(key);
                      const targetId = key === 'region' ? 'analysis-region' : key === 'grid' ? 'analysis-grid' : 'analysis-ocr';
                      document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }} style={{ minWidth: 0, padding: '8px 4px', borderRadius: 7, border: activeAnalysisTab === key ? '1px solid #2563eb' : '1px solid #dbe2ea', background: activeAnalysisTab === key ? '#eff6ff' : '#fff', color: activeAnalysisTab === key ? '#1d4ed8' : '#475569', fontSize: 12, fontWeight: activeAnalysisTab === key ? 700 : 500, cursor: 'pointer' }}>{label}</button>)}
                  </div>
                </div>
                {selectedRegionId !== null && tableRegions.find(region => region.id === selectedRegionId) && (() => { const region = tableRegions.find(item => item.id === selectedRegionId); return <div id="analysis-region" style={{ marginTop: 12, padding: 12, border: '1px solid #dbe2ea', borderRadius: 8, background: '#fff', lineHeight: 1.5 }}>
              <strong>선택한 표 후보 {region.id}</strong>
              <p className="muted small" style={{ margin: '6px 0 10px' }}>위치: X {Math.round(region.x_normalized * 1000) / 10}% · Y {Math.round(region.y_normalized * 1000) / 10}% / 크기: {Math.round(region.width_normalized * 1000) / 10}% × {Math.round(region.height_normalized * 1000) / 10}% / {region.manuallyCreated ? '직접 추가' : region.manuallyEdited ? '수정됨' : `검출 점수 ${region.confidence ?? '미측정'}`}</p>
              <button type="button" className="primary-btn" onClick={previewSelectedRegion}>선택 영역 이미지 미리보기</button>
              <button type="button" className="primary-btn" onClick={detectSelectedRegionGrid} disabled={gridDetectionLoading || !confirmedRegionIds.includes(region.id)} style={{ marginLeft: 8 }}>
                {gridDetectionLoading ? '행·열 분석 중…' : '표 행·열 분석'}
              </button>
              <button type="button" className="primary-btn" onClick={runSelectedRegionOcr} disabled={regionOcrLoading || !confirmedRegionIds.includes(region.id)} style={{ marginLeft: 8 }}>
                {regionOcrLoading ? '표 OCR 처리 중…' : '선택 영역 OCR 실행'}
              </button>
              {!confirmedRegionIds.includes(region.id) && <p className="muted small">OCR을 실행하려면 먼저 ‘영역 확인 완료’를 눌러 주세요.</p>}
              {gridDetectionError && <p className="status-message error-message">{gridDetectionError}</p>}
              {gridDetectionResult && <div id="analysis-grid" style={{ scrollMarginTop: 64, marginTop: 12, padding: 12, border: '1px solid #dbe2ea', borderRadius: 8, background: '#f8fafc' }}>
                <strong>표 행·열 분석 결과</strong>
                <p className="muted small" style={{ margin: '5px 0 10px' }}>
                  행 {gridDetectionResult.row_count}개 · 열 {gridDetectionResult.column_count}개 · 셀 영역 {gridDetectionResult.cell_count}개
                </p>
                {cropPreviewUrl ? <div style={{ position: 'relative', width: '100%', maxWidth: 760, margin: '0 auto', lineHeight: 0, background: '#fff' }}>
                  <img src={cropPreviewUrl} alt="표 구조 분석 이미지" style={{ display: 'block', width: '100%', height: 'auto' }} />
                  <svg viewBox={`0 0 ${gridDetectionResult.image_width} ${gridDetectionResult.image_height}`} preserveAspectRatio="none" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}>
                    {(gridDetectionResult.row_boundaries || []).map((y, index) => <line key={`r-${index}`} x1="0" y1={y} x2={gridDetectionResult.image_width} y2={y} stroke="#e11d48" strokeWidth="2" vectorEffect="non-scaling-stroke" />)}
                    {(gridDetectionResult.column_boundaries || []).map((x, index) => <line key={`c-${index}`} x1={x} y1="0" x2={x} y2={gridDetectionResult.image_height} stroke="#2563eb" strokeWidth="2" vectorEffect="non-scaling-stroke" />)}
                  </svg>
                </div> : <div style={{ padding: 12, border: '1px dashed #cbd5e1', borderRadius: 6, color: '#64748b', fontSize: 12, textAlign: 'center' }}>
                  이 버전에는 표 분석 미리보기 이미지가 저장되어 있지 않습니다. 표 행·열 분석을 다시 실행하면 미리보기가 복원됩니다.
                </div>}
                <p className="muted small" style={{ margin: '8px 0 0' }}>{gridDetectionResult.note}</p>
              </div>}
              {gridDetectionResult && <div style={{ marginTop: 12 }}>
                <button type="button" className="primary-btn" onClick={runCellByCellOcr} disabled={cellOcrLoading || !confirmedRegionIds.includes(region.id)}>
                  {cellOcrLoading ? '셀별 OCR 처리 중…' : '셀 단위 OCR 및 표 재구성'}
                </button>
                <p className="muted small" style={{ margin: '6px 0' }}>검출된 각 셀을 개별 OCR하고 행·열 순서대로 표로 재구성합니다. 병합 머리글은 우선 개별 셀로 표시됩니다.</p>
              </div>}
              {cellOcrError && <p className="status-message error-message">{cellOcrError}</p>}
              {cellOcrResult && <div id="analysis-ocr" style={{ scrollMarginTop: 64, marginTop: 12, padding: 12, border: '1px solid #dbe2ea', borderRadius: 8, background: '#fff' }}>
                <strong>셀 단위 OCR 및 표 재구성 결과</strong>
                <p className="muted small" style={{ margin: '5px 0 10px' }}>행 {cellOcrResult.row_count}개 · 열 {cellOcrResult.column_count}개 · 셀 {cellOcrResult.cell_count}개 · 평균 신뢰도 {cellOcrResult.mean_confidence == null ? '측정 불가' : `${cellOcrResult.mean_confidence}%`}</p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '0 0 10px' }}>
                  <span style={{ fontSize: 11, color: '#475569', fontWeight: 600 }}>셀 유형 자동 분류</span>
                  {Object.entries(cellOcrResult.classification_counts || {}).map(([label, count]) => (
                    <span key={label} style={{ padding: '3px 7px', borderRadius: 5, background: '#f1f5f9', color: '#475569', fontSize: 10 }}>{label} {count}</span>
                  ))}
                </div>
                <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
                  <table style={{ borderCollapse: 'collapse', width: '100%', minWidth: 620, tableLayout: 'fixed', fontSize: 11, background: '#fff' }}>
                    <colgroup>{(cellOcrResult.rows[0] || []).map((_, index) => <col key={`ocr-col-${index}`} style={{ width: `${100 / Math.max(1, cellOcrResult.column_count || cellOcrResult.rows[0].length)}%` }} />)}</colgroup>
                    <tbody>
                       {cellOcrResult.rows.map((row, ri) => <tr key={`ocr-row-${ri}`}>
                        {row.map((cell, ci) => <td key={`ocr-cell-${ri}-${ci}`} onClick={() => {
                          const sourceText = cell.text || '';
                          const parsed = parseChronologyFromOcr(sourceText);
                          setSelectedCellPreview({ ...cell, rowIndex: ri, columnIndex: ci });
                          setChronologySourceText(sourceText);
                          setChronologyValue(parsed.value);
                          setChronologyUncertainty(parsed.uncertainty);
                          setChronologyRelation(parsed.relation);
                          setChronologySecondValue(parsed.secondValue);
                          setChronologyUnit(parsed.unit);
                          setChronologyError('');
                        }} style={{ border: selectedCellPreview?.rowIndex === ri && selectedCellPreview?.columnIndex === ci ? '2px solid #2563eb' : '1px solid #cbd5e1', background: selectedCellPreview?.rowIndex === ri && selectedCellPreview?.columnIndex === ci ? '#eff6ff' : '#fff', padding: 6, verticalAlign: 'top', boxSizing: 'border-box', whiteSpace: 'normal', overflow: 'hidden', height: 112, maxHeight: 112, cursor: 'pointer' }}>
                          <div title={cell.text || ''} style={{ height: 48, maxHeight: 48, fontSize: 11, lineHeight: '16px', whiteSpace: 'pre-wrap', overflow: 'hidden', overflowWrap: 'anywhere', wordBreak: 'break-word', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical' }}>{cell.text || ''}</div>
                          <div style={{ display: 'flex', flexWrap: 'nowrap', alignItems: 'center', gap: 4, marginTop: 5, height: 18, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }}>
                            <span style={{ display: 'inline-block', padding: '2px 5px', borderRadius: 4, background: cell.cell_type === 'unclassified' ? '#f1f5f9' : '#e0f2fe', color: cell.cell_type === 'unclassified' ? '#64748b' : '#075985', fontSize: 10, fontWeight: 600 }}>
                              {cell.cell_type_label || '유형 미분류'}
                            </span>
                            <span style={{ color: '#94a3b8', fontSize: 10 }}>R{cell.row}·C{cell.column}{cell.confidence == null ? '' : ` · OCR ${Math.round(cell.confidence)}%`}</span>
                          </div>
                          {cell.expected_content && <div title={`예상 형식: ${cell.expected_content}`} style={{ marginTop: 3, color: '#94a3b8', fontSize: 10, height: 14, lineHeight: '14px', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>예상 형식: {cell.expected_content}</div>}

                        </td>)}
                      </tr>)}
                    </tbody>
                  </table>
                </div>
                <p className="muted small" style={{ margin: '8px 0 0' }}>{cellOcrResult.note} {cellOcrResult.source_dpi ? `원본 PDF ${cellOcrResult.source_dpi} DPI 렌더링 이미지에서 추출했습니다.` : ''} 셀 내용을 클릭해 직접 수정할 수 있어.</p>
              </div>}
              {regionOcrError && <p className="status-message error-message">{regionOcrError}</p>}
              {regionOcrResult && regionOcrResult.region_id === String(region.id) && <div style={{ marginTop: 12, padding: 12, border: '1px solid #dbe2ea', borderRadius: 8, background: '#f8fafc' }}>
                <strong>표 영역 OCR 결과</strong>
                <p className="muted small" style={{ margin: '5px 0 10px' }}>
                  {regionOcrResult.page_number}페이지 · 영역 {regionOcrResult.region_id} · 문자 {Number(regionOcrResult.character_count || 0).toLocaleString()}자 · 단어 {Number(regionOcrResult.word_count || 0).toLocaleString()}개 · 평균 신뢰도 {regionOcrResult.mean_confidence == null ? '측정 불가' : `${regionOcrResult.mean_confidence}%`}
                </p>
                <textarea readOnly value={regionOcrResult.text || ''} rows={12} style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', padding: 10, border: '1px solid #cbd5e1', borderRadius: 6, background: '#fff', fontFamily: 'inherit', lineHeight: 1.6 }} placeholder="인식된 텍스트가 없습니다." />
                <p className="muted small" style={{ margin: '8px 0 0' }}>현재 결과는 OCR 원문과 단어별 좌표·신뢰도를 반환합니다. 행·열 구조 복원과 연구자 수정·저장은 다음 단계에서 연결합니다.</p>
              </div>}
              {cropPreviewError && <p className="status-message error-message">{cropPreviewError}</p>}
              {cropPreviewUrl && <div style={{ marginTop: 12, padding: 12, border: '1px solid #dbe2ea', borderRadius: 8, background: '#f8fafc' }}>
                <strong>잘라낸 표 영역 미리보기</strong>
                <p className="muted small" style={{ margin: '5px 0 10px' }}>현재 PDF 페이지에서 선택한 사각형 내부만 잘라낸 이미지입니다. 아직 OCR 처리는 하지 않았습니다.</p>
                <img src={cropPreviewUrl} alt={`표 후보 ${region.id} 잘라낸 미리보기`} style={{ display: 'block', maxWidth: '100%', maxHeight: 560, objectFit: 'contain', border: '1px solid #cbd5e1', background: '#fff' }} />
              </div>}
                </div>; })()}
              </section>
            </div>
          </div> : <div className="empty-state"><strong>PDF 원문을 찾을 수 없습니다.</strong></div>}</div>
          <div className="evidence-panel"><div><strong>검색 문맥 및 원문 근거</strong><span className="page-label">{selected.page}페이지</span></div><p>{selected.snippet}</p><small>실제 PDF는 브라우저 PDF 뷰어에서 페이지 번호를 지정해 열람합니다. 가상 자료에는 실제 원문이 존재하지 않습니다.</small></div>
        </>}
      </div>
      </>}
    {selected && currentReport?.sourceType === 'uploaded' && !showSavedMaterials && <section
      className="report-save-dock"
      style={{
        position: 'sticky',
        bottom: 0,
        zIndex: 30,
        width: '100%',
        minHeight: 82,
        boxSizing: 'border-box',
        marginTop: 16,
        flexShrink: 0,
        padding: '12px 22px',
        border: '1px solid #dfe4ea',
        borderRadius: 10,
        background: '#fff',
        boxShadow: '0 2px 8px rgba(15,23,42,0.05)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 14
      }}>
      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <strong style={{ fontSize: 14, color: '#263445' }}>보고서 작업 저장</strong>
        <span style={{ fontSize: 12, color: '#788493', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {currentReport.title || currentReport.fileName || '현재 보고서'} · {selected.page || 1}페이지
          {status ? ` · ${status}` : ' · 작업 내용을 저장해 버전을 남깁니다.'}
        </span>
      </div>
      <button type="button" className="primary-btn" disabled={savingReport} onClick={() => saveCurrentReport()} style={{ flexShrink: 0, minWidth: 190, minHeight: 44 }}>
        {savingReport ? '저장 중…' : '현재 수정 내용 저장'}
      </button>
      <style>{`
        @media (max-width: 760px) {
          .report-save-dock { padding: 10px 12px !important; flex-wrap: wrap; }
          .report-save-dock button { min-width: 150px !important; }
        }
      `}</style>
    </section>}

    </main>

    {selectedCellPreview && <div role="dialog" aria-modal="true" aria-label="셀 원문 및 연대 정보 편집" onMouseDown={event => { if (event.target === event.currentTarget) setSelectedCellPreview(null); }} style={{ position: 'fixed', inset: 0, zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 18, background: 'rgba(15,23,42,0.48)' }}>
      <div style={{ width: 'min(760px, 96vw)', maxHeight: '90vh', overflowY: 'auto', background: '#fff', borderRadius: 12, border: '1px solid #cbd5e1', boxShadow: '0 18px 55px rgba(15,23,42,0.28)', padding: 18 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
          <div><strong style={{ fontSize: 16 }}>셀 원문 및 연대 정보 편집</strong><div className="muted small" style={{ marginTop: 4 }}>페이지 {selected?.page ?? '-'} · {selectedCellPreview.cell_type_label || '미분류'} · R{selectedCellPreview.row} C{selectedCellPreview.column}</div></div>
          <button type="button" className="secondary-btn" onClick={() => { setSelectedCellPreview(null);
             setChronologySourceText('');
             setChronologyValue('');
             setChronologyTextValue('');
             setChronologyUncertainty('');
             setChronologyRelation('±');
             setChronologySecondValue('');
             setChronologyUnit('BP');
             setChronologyError(''); }}>닫기 ×</button>
        </div>
        <div style={{ padding: 12, border: '1px solid #dbeafe', borderRadius: 8, background: '#eff6ff' }}>
          <strong style={{ fontSize: 13 }}>원본 셀 이미지</strong>
          {selectedCellPreview.image_preview
            ? <img src={selectedCellPreview.image_preview} alt={`원본 셀 이미지 R${selectedCellPreview.row} C${selectedCellPreview.column}`} style={{ display: 'block', maxWidth: '100%', maxHeight: 190, objectFit: 'contain', marginTop: 8, border: '1px solid #cbd5e1', background: '#fff' }} />
            : <p className="muted small">셀 이미지 미리보기가 없습니다.</p>}
          <p className="muted small" style={{ margin: '8px 0 0' }}>OCR 인식값: {selectedCellPreview.text || '(빈 셀)'} · 신뢰도: {selectedCellPreview.confidence == null ? '측정 불가' : `${Math.round(selectedCellPreview.confidence)}%`}</p>
        </div>
        <div style={{ marginTop: 14 }}>
          <strong>연대 정보 정리 및 검토</strong>
          <p className="muted small" style={{ margin: '5px 0 10px' }}>OCR 인식값을 원문과 대조한 뒤 연구자가 직접 검토해 저장합니다. 자동으로 연대를 확정하는 기능은 아닙니다.</p>
          <label style={{ display: 'block', fontSize: 12, fontWeight: 600 }}>원문 OCR / 판독 내용
            <textarea value={chronologySourceText} onChange={e => setChronologySourceText(e.target.value)} rows={2} placeholder="예: 2,450±50 BP" style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 5, padding: 9, border: '1px solid #cbd5e1', borderRadius: 6, font: 'inherit' }} />
          </label>
          <label style={{ display: 'block', marginTop: 10, fontSize: 12, fontWeight: 600 }}>문자형 연대값 / 시대·시기 표현
            <input type="text" value={chronologyTextValue} onChange={e => setChronologyTextValue(e.target.value)} placeholder="예: 청동기시대 전기, 도토리, 서기 3세기경" style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 5, padding: 9, border: '1px solid #cbd5e1', borderRadius: 6 }} />
            <span className="muted small" style={{ display: 'block', marginTop: 4, fontWeight: 400 }}>문자형 값을 입력하면 아래 숫자형 연대값·오차·연결 방식은 적용하지 않습니다.</span>
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(125px, 1fr))', gap: 9, marginTop: 10 }}>
            <label style={{ fontSize: 12, fontWeight: 600 }}>첫 번째 연대값
              <input type="text" inputMode="text" value={chronologyValue} onChange={e => setChronologyValue(e.target.value)} placeholder="예: 2450" style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 5, padding: 9, border: '1px solid #cbd5e1', borderRadius: 6 }} />
            </label>
            <label style={{ fontSize: 12, fontWeight: 600 }}>연결 방식
              <select value={chronologyRelation} onChange={e => setChronologyRelation(e.target.value)} style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 5, padding: 9, border: '1px solid #cbd5e1', borderRadius: 6 }}>
                <option value="±">± 오차</option><option value="to">to 범위</option><option value="or">or 대안</option>
              </select>
            </label>
            {chronologyRelation === '±' ? <label style={{ fontSize: 12, fontWeight: 600 }}>오차값
              <input type="text" inputMode="text" value={chronologyUncertainty} onChange={e => setChronologyUncertainty(e.target.value)} placeholder="예: 50" style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 5, padding: 9, border: '1px solid #cbd5e1', borderRadius: 6 }} />
            </label> : <label style={{ fontSize: 12, fontWeight: 600 }}>두 번째 연대값
              <input type="text" inputMode="text" value={chronologySecondValue} onChange={e => setChronologySecondValue(e.target.value)} placeholder="예: 2400" style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 5, padding: 9, border: '1px solid #cbd5e1', borderRadius: 6 }} />
            </label>}
            <label style={{ fontSize: 12, fontWeight: 600 }}>연대 기준
              <select value={chronologyUnit} onChange={e => setChronologyUnit(e.target.value)} style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 5, padding: 9, border: '1px solid #cbd5e1', borderRadius: 6 }}>
                <option value="BP">BP</option><option value="BC">BC</option><option value="없음">단위 없음</option>
              </select>
            </label>
          </div>
          <div style={{ marginTop: 10, padding: 10, borderRadius: 6, background: '#f8fafc', fontSize: 13 }}>
            <strong>조합 미리보기: </strong>{chronologyTextValue.trim() || (chronologyValue.trim() ? `${chronologyValue.trim()}${chronologyRelation === '±' ? (chronologyUncertainty.trim() ? ` ± ${chronologyUncertainty.trim()}` : '') : ` ${chronologyRelation} ${chronologySecondValue.trim() || '…'}`} ${chronologyUnit === '없음' ? '' : ` ${chronologyUnit}`}` : '문자형 또는 숫자형 연대값을 입력해 주세요.')}
          </div>
          {chronologyError && <p className="status-message error-message">{chronologyError}</p>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
            <button type="button" className="secondary-btn" onClick={() => { setSelectedCellPreview(null);
               setChronologySourceText('');
               setChronologyValue('');
             setChronologyTextValue('');
               setChronologyUncertainty('');
               setChronologyRelation('±');
               setChronologySecondValue('');
               setChronologyUnit('BP');
               setChronologyError(''); }}>취소</button>
            <button type="button" className="primary-btn" onClick={saveChronologyRecord}>검토한 연대 정보 저장</button>
          </div>
          {chronologyRecords.length > 0 && <div style={{ marginTop: 16 }}>
            <strong>저장한 연대 정보 ({chronologyRecords.length}건)</strong>
            <div style={{ overflowX: 'auto', marginTop: 7 }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead><tr><th style={{ textAlign: 'left', padding: 6, borderBottom: '1px solid #cbd5e1' }}>정리 연대</th><th style={{ textAlign: 'left', padding: 6, borderBottom: '1px solid #cbd5e1' }}>페이지 / 셀</th><th style={{ textAlign: 'left', padding: 6, borderBottom: '1px solid #cbd5e1' }}>원문 OCR</th></tr></thead>
                <tbody>{chronologyRecords.map(record => <tr key={record.id}><td style={{ padding: 6, borderBottom: '1px solid #e2e8f0', fontWeight: 700 }}>{record.formatted}</td><td style={{ padding: 6, borderBottom: '1px solid #e2e8f0' }}>{record.page ? `${record.page}페이지` : '-'} {record.cell}</td><td style={{ padding: 6, borderBottom: '1px solid #e2e8f0', whiteSpace: 'pre-wrap' }}>{record.sourceText || '-'}</td></tr>)}</tbody>
              </table>
            </div>
          </div>}
        </div>
      </div>
    </div>}
    {showUpload && <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setShowUpload(false)}}><div className="modal"><div className="modal-head"><div><div className="eyebrow">ADD DOCUMENT</div><h2>발굴조사보고서 PDF 등록</h2></div><button className="close-btn" disabled={uploading} onClick={()=>{setShowUpload(false);setUploadProgress(null);setStatus('');}}>×</button></div><p className="modal-desc">PDF를 선택하면 전체 페이지의 텍스트를 추출하고, 지정한 페이지는 선택한 유형에 맞춰 OCR 처리합니다. 업로드 후 ‘현재 수정 내용 저장’을 누르면 원본 PDF와 추출·수정 데이터가 이 브라우저의 저장 자료에 보관됩니다.</p>{!uploadProgress?.completed && <><div className="form-grid"><label>보고서 제목<input value={uploadTitle} onChange={e=>setUploadTitle(e.target.value)} placeholder="보고서 정식 명칭"/></label><label>조사기관 / 발간기관<input value={uploadInstitution} onChange={e=>setUploadInstitution(e.target.value)} placeholder="기관명"/></label><label>발간연도<input value={uploadYear} onChange={e=>setUploadYear(e.target.value)} placeholder="예: 2024"/></label><label>조사 지역<input value={uploadRegion} onChange={e=>setUploadRegion(e.target.value)} placeholder="예: 경상남도 창원시"/></label><label>시대<select value={uploadPeriod} onChange={e=>setUploadPeriod(e.target.value)}><option value="">선택</option>{['구석기시대','신석기시대','청동기시대','초기철기시대','원삼국시대','삼국시대','남북국시대','고려시대','조선시대','미상'].map(x=><option key={x}>{x}</option>)}</select></label></div><div className="form-grid" style={{ marginTop: 14 }}>
          <label>OCR 페이지 번호<input type="number" min="1" step="1" value={ocrPageNumber} onChange={e=>setOcrPageNumber(e.target.value)} placeholder="예: 184" /></label>
          <label>페이지 유형<select value={ocrPageType} onChange={e=>setOcrPageType(e.target.value)}>
            <option value="본문">일반 본문</option>
            <option value="목차">목차</option>
            <option value="표">표 중심</option>
            <option value="도판">도판·사진 중심</option>
          </select></label>
        </div><input ref={fileRef} type="file" accept="application/pdf,.pdf" className="file-input" onChange={e=>{handleUpload(e.target.files?.[0]);e.target.value='';}}/><button type="button" className="file-drop" onClick={()=>fileRef.current?.click()} onDragOver={e=>{e.preventDefault(); if(!uploading) setIsDragOver(true);}} onDragLeave={e=>{e.preventDefault(); setIsDragOver(false);}} onDrop={e=>{e.preventDefault(); setIsDragOver(false); if(!uploading) handleUpload(e.dataTransfer.files?.[0]);}} disabled={uploading} style={{ border: isDragOver ? '2px dashed #2563eb' : undefined, background: isDragOver ? '#eff6ff' : undefined, outline: isDragOver ? '2px solid rgba(37,99,235,.12)' : undefined }}><span className="file-icon">⇧</span><strong>{uploading?'PDF 분석 중…':isDragOver?'여기에 PDF를 놓으세요':'PDF 파일 선택 또는 드래그'}</strong><small>PDF 파일을 이 영역으로 끌어다 놓거나 클릭해 선택할 수 있습니다. 전체 페이지 텍스트를 추출하고 지정 페이지를 OCR 처리합니다.</small></button></>}{uploadProgress && <div className="extraction-panel"><div className="extraction-head"><strong>PDF 텍스트 추출 현황</strong><span className={uploadProgress.completed?'extraction-done':'extraction-running'}>{uploadProgress.phase}</span></div>{uploadProgress.total > 0 && <><div className="extraction-count"><strong>{uploadProgress.current.toLocaleString()} / {uploadProgress.total.toLocaleString()}</strong><span>페이지</span><b>{Math.round(uploadProgress.current / uploadProgress.total * 100)}%</b></div><div className="progress-track"><div className="progress-fill" style={{width:`${uploadProgress.current / uploadProgress.total * 100}%`}}/></div><div className="extraction-stats"><div><strong>{uploadProgress.extractedPages.toLocaleString()}</strong><span>텍스트 추출 페이지</span></div><div><strong>{uploadProgress.emptyPages.toLocaleString()}</strong><span>텍스트 없음</span></div><div><strong>{(uploadProgress.failedPages || 0).toLocaleString()}</strong><span>추출 오류</span></div><div><strong>{uploadProgress.characters.toLocaleString()}</strong><span>추출 문자 수</span></div></div></>}{uploadProgress.ocrMessage && <p className="status-message">{uploadProgress.ocrMessage}</p>}{uploadProgress.ocrPages > 0 && <p className="status-message">OCR 처리 페이지: {uploadProgress.ocrPages}페이지</p>}{uploadProgress.preview && <div className="extraction-preview"><strong>추출 텍스트 미리보기</strong><p>{uploadProgress.preview}</p></div>}{uploadProgress.error && <p className="status-message error-message">오류: {uploadProgress.error}</p>}{uploadProgress.completed && <>
            <p className="status-message">분석이 완료됐어요. 전체 페이지 텍스트 추출과 지정 페이지 OCR 처리를 마쳤습니다.</p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
              <button type="button" className="primary-btn" disabled={savingReport} onClick={() => saveCurrentReport(reports.find(item => item.id === uploadProgress.reportId))}>
                {savingReport ? '저장 중…' : '현재 수정 내용 저장'}
              </button>
              <button type="button" className="secondary-btn" onClick={() => { setShowUpload(false); setUploadProgress(null); }}>
                업로드 완료 · 닫기
              </button>
            </div>

            {comparisonFile && <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid #e5e7eb' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div><strong>OCR 방식 비교 시험</strong><p className="muted small" style={{ margin: '4px 0 0' }}>동일한 PDF {OCR_COMPARE_PAGE}페이지를 PSM 3·4·6으로 각각 인식합니다.</p></div>
                <button className="primary-btn" disabled={comparing} onClick={runOcrComparison}>{comparing ? '비교 중…' : 'PSM 3·4·6 비교 실행'}</button>
              </div>
              {comparisonError && <p className="status-message error-message">{comparisonError}</p>}
              {comparisonResults && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10, marginTop: 12 }}>
                {comparisonResults.results.map(result => <section key={result.psm} style={{ border: '1px solid #e1e5eb', borderRadius: 10, padding: 12, minWidth: 0 }}>
                  <strong>PSM {result.psm}</strong>
                  <div className="muted small" style={{ margin: '5px 0 10px' }}>문자 수: {Number(result.character_count || 0).toLocaleString()} · 평균 신뢰도: {result.mean_confidence == null ? '측정 불가' : `${result.mean_confidence}%`}</div>
                  <pre style={{ whiteSpace: 'pre-wrap', overflowY: 'auto', maxHeight: 230, font: '12px/1.65 inherit', margin: 0, padding: 9, background: '#f8fafc', borderRadius: 6 }}>{result.text || '인식된 텍스트가 없습니다.'}</pre>
                  <button className="text-link" style={{ marginTop: 8 }} onClick={() => navigator.clipboard?.writeText(result.text || '')}>결과 복사</button>
                </section>)}
              </div>}
            </div>}
          </>}</div>}{status && <p className="status-message">{status}</p>}<div className="modal-actions"><button className="secondary-btn" disabled={uploading} onClick={()=>{setShowUpload(false);setUploadProgress(null);setStatus('');}}> {uploadProgress?.completed?'닫기':'취소'}</button>{uploadProgress?.completed ? <button className="primary-btn" onClick={()=>{setShowUpload(false);setUploadProgress(null);setStatus('');}}>등록 자료 열기</button> : <button className="primary-btn" disabled={uploading} onClick={()=>fileRef.current?.click()}>{uploading?'분석 중…':'PDF 파일 선택'}</button>}</div></div></div>}
    {status && !showUpload && <div className="toast" onClick={()=>setStatus('')}>{status}<button>×</button></div>}
  </div>;
}
