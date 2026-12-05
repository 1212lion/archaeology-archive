# 발굴조사보고서 아카이브 - 공개 배포 준비본

이 폴더는 기존 React 홈페이지와 Python OCR API를 공개 호스팅에 올리기 위한 배포 준비본입니다.

## 구성
- `frontend/`: React + Vite 홈페이지
- `backend/`: FastAPI + Tesseract OCR + OpenCV API
- `render.yaml`: Render 백엔드 배포 설정
- `frontend/vercel.json`: Vercel SPA 라우팅 설정

## 1. 백엔드 배포 (Render)
1. 이 폴더 전체를 GitHub 저장소에 올립니다.
2. Render에서 New > Blueprint를 선택하고 저장소를 연결합니다.
3. `render.yaml` 설정을 읽어 OCR 서버를 생성합니다.
4. Render 서비스의 환경변수 `ALLOWED_ORIGINS`에 프론트엔드 주소를 입력합니다. 예: `https://your-site.vercel.app`
5. 배포 후 `https://백엔드주소/health`에 접속해 `{"status":"ok"}` 응답을 확인합니다.

## 2. 프론트엔드 배포 (Vercel)
1. Vercel에서 GitHub 저장소를 연결합니다.
2. Root Directory를 `frontend`로 지정합니다.
3. 환경변수 `VITE_OCR_API_URL`에 Render 백엔드 주소를 입력합니다. 예: `https://your-ocr-service.onrender.com`
4. Build Command는 `npm run build`, Output Directory는 `dist`로 둡니다.
5. 배포가 끝나면 Vercel 주소로 접속합니다.

## 3. 로컬 실행
프론트엔드:
```bash
cd frontend
npm install
npm run dev
```
백엔드는 Python 3.12 환경에서:
```bash
cd backend
pip install -r requirements.txt
# Tesseract OCR과 한국어/영어 언어 데이터 설치 필요
uvicorn main:app --reload --host 127.0.0.1 --port 8000
```
프론트엔드 `.env.local` 예시:
```env
VITE_OCR_API_URL=http://127.0.0.1:8000
```

## 중요: 현재 버전의 공개 운영 한계
- OCR API와 홈페이지를 배포할 수 있도록 설정했지만, 보고서 저장·버전 기록은 현재 브라우저 IndexedDB 기반입니다. 따라서 저장 자료가 모든 방문자에게 공유되거나 서버에 영구 보관되는 구조는 아닙니다.
- 업로드한 PDF와 분석 결과는 현재 사용자의 브라우저에 저장됩니다. 다른 기기/브라우저에서 자동으로 이어지지 않습니다.
- 실제 공동 아카이브 운영 전에는 사용자 로그인·권한, 서버 데이터베이스, 객체 스토리지(S3 호환 등), 백업·삭제 정책을 추가해야 합니다.
- OCR API는 공개 URL로 접근 가능해질 수 있으므로, 인증·요청 제한·파일 크기 제한을 추가하기 전에는 민감하거나 저작권상 공개 권한이 확인되지 않은 PDF를 올리지 마세요.
- 이 배포본은 실제 외부 호스팅 계정에 배포된 상태가 아닙니다. GitHub, Render, Vercel 계정 연결과 배포 승인은 사용자가 진행해야 합니다.

## 데이터
`frontend/src/data.js`는 실제 보고서 정보를 임의로 만들어 넣지 않도록 빈 초기 목록으로 설정했습니다. 기존에 보유한 검증된 `data.js`가 있다면 해당 파일로 교체할 수 있습니다.
