# Echo 설치 및 운영 가이드 (SETUP.md)

## 1. 현재 배포 정보 (URL 유지용)
- **프론트엔드 (GitHub Pages)**: https://jason2538.github.io/echo-messenger/
- **GitHub 저장소**: https://github.com/Jason2538/echo-messenger
- **Google Apps Script ID**: `1VtSvMaiqybk3HNL_fvXwt212DwJvJt0VtRueURo2xp2sfb_kxNv14-6r`
- **웹앱 배포 ID (절대 변경 금지)**: `AKfycbwONzBdTxG16gpVxlE4hONdeZME6vfhpBhx7p75jj2qUspTwd-wOC4HvuSXzr1ByZ-zqg`
- **백엔드 API URL**: `https://script.google.com/macros/s/AKfycbwONzBdTxG16gpVxlE4hONdeZME6vfhpBhx7p75jj2qUspTwd-wOC4HvuSXzr1ByZ-zqg/exec`

### 백엔드 업데이트 방법 (URL이 바뀌지 않게!)
```powershell
cd gas
clasp.cmd push --force
clasp.cmd deploy -i AKfycbwONzBdTxG16gpVxlE4hONdeZME6vfhpBhx7p75jj2qUspTwd-wOC4HvuSXzr1ByZ-zqg -d "Echo API 업데이트"
```

---

## 2. 스마트폰에 앱처럼 설치하는 방법

### 아이폰 (iOS 16.4 이상, Safari 필수)
![홈 화면에 추가 안내](assets/illustrations/ios-install.svg)
1. **Safari**로 https://jason2538.github.io/echo-messenger/ 에 접속합니다.
2. 화면 아래쪽 가운데 **공유 버튼(□↑)** 을 누릅니다.
3. 아래로 내려 **홈 화면에 추가** → 오른쪽 위 **추가**를 누릅니다.
4. 홈 화면에 생긴 **Echo** 아이콘을 눌러 실행한 뒤, **설정 → 푸시 알림 받기**를 켭니다.

### 갤럭시 / 안드로이드 (Chrome 또는 삼성 인터넷)
1. **Chrome**으로 https://jason2538.github.io/echo-messenger/ 에 접속합니다.
2. 오른쪽 위 **⋮ 메뉴 → 앱 설치(또는 홈 화면에 추가)** 를 누릅니다.
3. 설치된 **Echo** 앱을 열고 **설정 → 푸시 알림 받기**를 켭니다.

---

## 3. 앱 종료·잠금화면 및 방해금지 모드 알림 설정
Echo 서버(`Push.gs`)는 모든 푸시를 **최우선순위(`Urgency: high`, `android.priority: HIGH`, `apns-priority: 10`, `time-sensitive`)** 로 발송합니다.
방해금지 모드 중에도 화면이 켜지고 알림이 오게 하려면 기기에서 Echo를 예외 앱으로 한 번만 등록해 주세요:
- **아이폰**: `설정 → 집중 모드 → 방해금지 → 앱 → 허용할 앱 추가 → Echo 선택`
- **갤럭시**: `설정 → 알림 → 방해 금지 → 앱 알림 → 허용할 앱에 Echo(또는 Chrome) 추가`

---

## 4. 친구 초대하기 (초대 코드로 외부인 가입 차단)
1. Apps Script 에디터(https://script.google.com/d/1VtSvMaiqybk3HNL_fvXwt212DwJvJt0VtRueURo2xp2sfb_kxNv14-6r/edit) → 왼쪽 **프로젝트 설정(⚙️)** → **스크립트 속성 추가**
2. 속성 이름: `INVITE_CODE`, 값: 원하는 초대 코드(예: `ECHO2026`) → 저장
3. 이제 회원가입 시 해당 초대 코드를 아는 친구만 가입할 수 있습니다.

---

## 5. Firebase 무료(Spark) 푸시 알림 연결 방법
1. https://console.firebase.google.com/ 에서 프로젝트 생성 → **웹 앱(`</>`)** 추가 → `firebaseConfig` 6개 값 복사
2. **프로젝트 설정 → Cloud Messaging → 웹 푸시 인증서 → 키 쌍 생성** → `VAPID 공개키` 복사
3. **프로젝트 설정 → 서비스 계정 → 새 비공개 키 생성** → 다운로드된 `.json` 전체 내용을 Apps Script **스크립트 속성** `FCM_SA_JSON`에 붙여넣고 저장
4. `config.js`의 `FIREBASE` 6개 값과 `VAPID_PUBLIC_KEY`를 채워 `git push`하면 백그라운드 푸시가 활성화됩니다.

---

## 6. 처음부터 새로 설치하는 방법
1. 저장소를 포크(Fork)하고 GitHub Pages(`main` 브랜치 루트) 활성화
2. https://script.google.com/home/usersettings 에서 **Google Apps Script API 켜기**
3. `npm install -g @google/clasp` → `clasp login`
4. `cd gas` → `clasp create --type standalone --title "Echo Messenger API"` → `clasp push --force`
5. Apps Script 에디터에서 `Setup.gs`의 `setup()` 1회 실행(권한 허용) → 스프레드시트와 Drive 폴더 자동 생성
6. `clasp deploy -d "v1"`로 웹앱 배포 후 발급된 URL을 `config.js`의 `GAS_URL`에 입력하고 푸시

---

## 7. 문제 해결 FAQ
- **Q. 아이폰에서 알림이 안 와요.**
  - 반드시 Safari에서 **홈 화면에 추가**로 설치한 아이콘을 통해 열어야 하며, iOS 16.4 이상이어야 합니다.
  - 현재 그 채팅방을 보고 있는 중에는 중복 알림 방지를 위해 푸시가 생략됩니다.
- **Q. 파일 업로드가 중간에 멈췄어요.**
  - 같은 파일을 다시 선택하면 IndexedDB에 저장된 세션으로 **자동 이어 올리기**가 진행됩니다. 브라우저 CORS가 막힐 경우 Apps Script 릴레이 경로로 자동 전환됩니다.
- **Q. 상단/하단에 "연결 중…"이 계속 떠요.**
  - 인터넷 연결을 확인하거나 Apps Script 일일 할당량 일시 초과일 수 있습니다. 지수 백오프로 자동 복구되며, 계속되면 앱을 새로고침해 주세요.
- **Q. 로그인 5회 틀려서 잠겼어요.**
  - 보안을 위해 10분간 자동 잠금됩니다. 10분 후 다시 로그인해 주세요.
