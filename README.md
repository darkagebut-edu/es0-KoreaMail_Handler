# es0-KoreaMail_Handler (`es0-koreamail-handler`)

공직자통합메일(`https://mail.korea.kr` / `https://kmmbox.korea.kr`) 및 주소록(`/card/mainframe`)을 **Antigravity + `ego-browser`** 환경에서 외부 메신저·써드파티 서버 없이 세션 내부만으로 안전하고 빠르게 제어하는 전용 스킬입니다(PC 및 스마트폰 Web Remote 접속 모두 지원).

- **현재 버전:** `v0.2.2`
- **디렉터리 / 저장소명:** `es0-KoreaMail_Handler`
- **스킬 식별자 (`SKILL.md` `name`):** `es0-koreamail-handler`

---

## 1. 핵심 아키텍처

1. **영구 Warm Tab 세션 보유 & 30분 자동 연장 (`session_manager.mjs` + `keepalive.mjs`)**
   - 일반 메일·주소록 작업 완료 시 브라우저 탭을 닫지 않고 `keep: ["p1"]`로 보존하여 다음 지시 시 **`~33ms`** 만에 재연결합니다(사용자 고유 탭 `Space 0` 절대 불간섭).
   - 30분 주기(`*/30 * * * *`) `POST /loginextend.json` 연장으로 60분 유휴 로그아웃을 방지하며, 약 10시간 경과 등 서버 측 강제 종료 감지 시 `DISCONNECTED_BY_SERVER` 상태를 기록하고 크론을 자동 정리합니다.
   - 세션 종료(`/logout`)는 사용자가 명시적으로 지시한 경우에만 수행합니다.
2. **System 1(기계적 에이전틱 RPA) + System 2(예외 판단) 이중 엔진 (`kmmbox_rpa.mjs`)**
   - 매 작업 즉석 JS 코딩 없이 **11대 표준 시나리오**(메일 목록·검색, 본문 확인, 작성·임시저장, 발송, 읽음/안읽음, 사용자 메일함 `a/b/c` 분류, 주소록 추가/삭제, 그룹 추가/삭제)를 정형 동일 출처 XHR + ExtJS 그리드 동기화로 **`1~2초`** 내 처리합니다.
   - 미존재 폴더(`FOLDER_NOT_FOUND`), 비어 있지 않은 그룹 삭제(`GROUP_NOT_EMPTY`), 동명이인 연락처(`AMBIGUOUS_CONTACT_MATCH`) 등 제약 충돌 시에만 구조화 예외 코드를 반환해 에이전트(System 2)가 대안을 제안합니다.
3. **기기 환경별 대화창 내 이중 재인증 (`qr_login.mjs` & `ID / OTP`)**
   - **보조화면(PC·태블릿) 접속 시:** `qr_login.mjs`가 `li.no3 a`로 모바일 공무원증 QR을 띄우는 동시에 `window.alert` 비차단 처리 및 2초 주기 `qrCodeLogin()` 자동 감지 폴링(`?op=watch`)을 수행해 스마트폰 스캔 완료 즉시 자동 로그인합니다.
   - **단일 스마트폰 Web Remote 접속 시:** 6자리 문자 인증번호(`ID / OTP`)를 디스크 평문 저장 없이 메모리 쿼리 파라미터로 전달해 로그인합니다.
4. **2중 프롬프트 인젝션 방어 (CDI: 경량 CDR + CaMeL/FIDES 발송 게이트)**
   - **Stage 1 (`read_mail_cdr.mjs` → `cdr_sanitize.py`):** Chromium `getComputedStyle` 가시성·명도 대비 필터 + Python 표준라이브러리 유니코드(`Zero-width`·`Bidi`·`Unicode Tags`) 정화, 데이터 표 Markdown 보존, 본문 링크 `[도메인: example.com]` 치환 및 무작위 논스 Spotlighting(`<<<UNTRUSTED_MAIL_BODY_...>>>`) 격리.
   - **Stage 2 (`prepare_send_spec.py` → 사용자 승인 → `send_approved_spec.mjs`):** 모든 발송은 `spec_sha256` 및 첨부파일별 SHA-256 해시가 디스크 재검증(TOCTOU 방어)을 통과하고 사용자가 명시 승인한 경우에만 실행됩니다.

---

## 2. 여러 장비(협업자) 설치 및 GitHub 동기화 방법

### 사전 요구사항
- **Antigravity** 및 **`ego-browser` (Ego Lite CLI v2.2.1+)** 설치
- **Python 3.10+** (외부 `pip` 패키지 불필요 — 100% 표준라이브러리만 사용)
- **Git 2.30+**

### 신규 장비 최초 설치 (`git clone`)

전역 스킬 경로(`~/.gemini/config/skills/es0-KoreaMail_Handler`)에 바로 클론하면 모든 워크스페이스에서 즉시 활성화됩니다.

**Windows (PowerShell):**
```powershell
New-Item -ItemType Directory -Force "$HOME\.gemini\config\skills" | Out-Null
git clone https://github.com/darkagebut-edu/es0-KoreaMail_Handler.git "$HOME\.gemini\config\skills\es0-KoreaMail_Handler"
```

**macOS / Linux:**
```bash
mkdir -p ~/.gemini/config/skills
git clone https://github.com/darkagebut-edu/es0-KoreaMail_Handler.git ~/.gemini/config/skills/es0-KoreaMail_Handler
```

### 기존 장비 업데이트 동기화 (`git pull`)

> 런타임 세션 상태 파일(`session-state.json`, `*.lock`)은 `.gitignore`에 의해 제외되므로 장비 간 충돌 없이 코드만 동기화됩니다.

```powershell
git -C "$HOME\.gemini\config\skills\es0-KoreaMail_Handler" pull --ff-only
```

---

## 3. 디렉터리 구조 및 자동화 테스트

```text
es0-KoreaMail_Handler/
├── SKILL.md                        # 메인 스킬 지침 (name: es0-koreamail-handler, v0.2.2)
├── README.md                       # 다중 장비 설치·동기화 안내서
├── references/
│   └── mail-operations.md          # kmmbox XHR 스키마·셀렉터·CDI 상세 레퍼런스
├── scripts/
│   ├── session_manager.mjs         # Warm Tab 보유(~33ms), 상태 기록, 명시적 로그아웃
│   ├── keepalive.mjs               # 30분 주기 세션 연장 및 서버 강제종료 감지
│   ├── qr_login.mjs                # 비차단 모바일 공무원증 QR 오픈·자동 감지 폴링
│   ├── kmmbox_rpa.mjs              # 11대 시나리오 기계적 RPA 디스패처 + 예외 코드
│   ├── read_mail_cdr.mjs           # Stage 1A 브라우저 가시성·색대비 추출기
│   ├── cdr_sanitize.py             # Stage 1B 유니코드·표·링크 정화 및 Spotlighting
│   ├── prepare_send_spec.py        # Stage 2A 발송 스펙·첨부 SHA-256 생성기
│   └── send_approved_spec.mjs      # Stage 2B 해시 재검증 결정적 발송·임시저장 실행기
└── tests/
    ├── test_cdi_defense.py         # CDR 및 CaMeL/FIDES 방어 회귀 테스트 (9종)
    ├── test_v020_rpa_and_session.py# Warm Tab, Keep-Alive 동시성, 11대 RPA 테스트 (10종)
    └── test_v021_qr_login.py       # 비차단 QR 자동 감지 및 리다이렉트 복구 테스트 (7종)
```

### 전체 검증 스위트 실행 (26개 테스트)
```powershell
python -m unittest discover -s "$HOME\.gemini\config\skills\es0-KoreaMail_Handler\tests" -p "test_*.py" -v
```
