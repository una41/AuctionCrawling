# 대법원 경매 신건 수집기

대법원 경매 사이트(courtauction.go.kr)에서 경매 물건을 자동으로 수집해 Firestore에 저장하는 Firebase Cloud Functions 크롤러입니다.

---

## 검색 조건

| 항목 | 값 |
|------|-----|
| 법원 | 전체 |
| 날짜 | 오늘(KST) ~ 오늘(KST) |
| 용도 | 토지 → 건물 순서로 각각 별도 검색 |
| 유찰횟수 | 전체 ~ 1회 (신건 + 1회 유찰만) |

---

## 수집 필드

| 필드 | 설명 |
|------|------|
| `courtName` | 법원명 |
| `caseNumber` | 사건번호 (예: 2025타경12345) |
| `duplicateCaseNumber` | 중복사건번호 |
| `itemNumber` | 물건번호 |
| `useTypeCategory` | 토지 or 건물 |
| `useType` | 세부 용도 (대지, 아파트 등) |
| `address` | 소재지 주소 |
| `appraisalPrice` | 감정평가액 |
| `minPrice` | 최저매각가격 |
| `saleDate` | 매각기일 |
| `status` | 0 = 신건 / 1 = 유찰 1회 |

---

## 검색시 다수의 페이지가 존대 할때 처리 방식

1. 검색 결과가 나온 다음에 화면의 "페이지당 표시 건수" 셀렉트박스를 40으로 설정 변경
2. 페이지 내 "총 N건" 텍스트 파싱 → 총 페이지 = `Math.ceil(총 물건수 / 40)`
3. "마지막 페이지" 버튼으로 실제 총 페이지 수 검증
4. **마지막 페이지 → 1페이지** 역순으로 크롤링 (최신 물건부터 수집)
5. 이전 페이지 버튼 클릭 후 첫 번째 항목 docId 변경 감지로 이동 확인
6. 토지 모든 페이지 완료 후 건물 모든페이지 수집

---

## 재개(Resume) 및 오류 재시도

### 체크포인트 (crawl_status/checkpoint)
- 페이지 수집 완료마다 `{ date, useTypeIndex, completedPage }` 저장
- 오류 발생 시 체크포인트 유지 → 재실행 시 중단된 페이지 다음부터 자동 이어서 시작
- 날짜가 다르거나 정상 완료된 경우 체크포인트 무시하고 처음부터 시작
- 재개 시 Next 버튼으로 해당 페이지까지 빠른 이동 후 수집 재개

### 오류 재시도
- 페이지 추출 실패 시 최대 3회 자동 재시도 (시도마다 3초 간격 증가)

---

## 저장 로직 (중복 처리)

| 상황 | 처리 |
|------|------|
| 신건(status=0) | 새로 저장 |
| 유찰 1회 + DB에 신건 있음 | status만 1로 업데이트 |
| 유찰 1회 + DB에 신건 없음 | 스킵 |
| 이미 저장된 물건 | 건너뜀 |

---

## Firestore 컬렉션

| 컬렉션 | 용도 |
|--------|------|
| `auctions` | 수집된 경매 물건 (docId: `사건번호_물건번호`) |
| `auction_auto` | 크롤 실행 이력 |
| `crawl_status/current` | 실시간 크롤 진행 상태 (대시보드용) |
| `crawl_status/checkpoint` | 재개용 체크포인트 (date / useTypeIndex / completedPage) |

---

## 실행 방법

### 수동 실행
```
https://triggermanualcrawler-smgpxezlca-du.a.run.app
```
또는 대시보드에서 **파싱 시작** 버튼 클릭

### 자동 스케줄러
매일 새벽 3시(KST) 자동 실행 (`dailyAuctionCrawler`)

### 대시보드
```
https://auction-e613e.web.app
```
실시간 크롤 상태, 페이지 진행률, 로그, 수집 물건 목록 확인

---

## 기술 스택

- Firebase Functions v2 (Node.js 20, asia-northeast3)
- Playwright + @sparticuz/chromium (서버리스 브라우저 자동화)
- Firestore (데이터 저장)
- Firebase Hosting (대시보드)
