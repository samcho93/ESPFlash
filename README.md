# ESPFlash

KOREM 커피머신 **P4(메인 제어기)·S3(그룹 위성 HMI)** 펌웨어를 **컴파일러·ESP-IDF 없이** 브라우저에서
업로드하는 웹 플래셔. Web Serial + [esptool-js](https://github.com/espressif/esptool-js) 0.7.0 (vendor/ 포함, 외부 CDN 불필요).

## 실행

Web Serial 은 보안 컨텍스트에서만 동작 → **Chrome / Edge** 로 `http://localhost` 또는 `https://` 에서 연다.

```
node server.js --open        # http://localhost:7400
```

GitHub Pages(저장소 Settings → Pages → `main` / root)로 게시하면 설치 없이 URL 로 바로 사용 가능.

## 기능

| 단계 | 내용 |
|------|------|
| 화면 구성 | 왼쪽: 1·2·3 단계, 오른쪽: 메모리 덤프 + 로그. 데스크톱에서 페이지 스크롤 없이 한 화면(파일 목록·hex·로그만 내부 스크롤) |
| 1. 대상·시리얼 | P4 / S3 선택, 통신 속도, 포트 선택·연결(자동 부트모드 진입 → 스텁 업로드). 칩·기능·MAC·플래시 용량 표시, **대상 칩 불일치 시 차단** |
| 2. 펌웨어 읽기 | `build/` 폴더 열기(또는 드래그) → `flash_args` 로 주소 자동 설정, `flasher_args.json` 으로 대상 자동 선택. 개별 `.bin` 추가 시 파일명·헤더로 주소 추정. 이미지 헤더 분석(칩 ID·앱 이름/버전/빌드일·파티션 테이블), 4KB 정렬·영역 겹침·용량 초과·칩 불일치 검사 |
| 3. 업로드 | 압축 전송, MD5 검증, 전체 지우기, flash mode/freq/size(기본 keep), 파일별·전체 진행 막대·속도·남은 시간·단계 목록, 완료 후 하드 리셋 |
| 4. 메모리 덤프 | 장치 플래시 임의 영역 읽기(프리셋: 부트로더·파티션 테이블·장치 파티션), 파티션 테이블 파싱, hex 뷰어(4KB 페이지·주소 이동), `.bin` 저장. **업로드 후 리드백 비교** / 파일별 ⇄ 로 장치 내용과 바이트 비교(불일치 강조) |

## 데스크톱 실행파일 (Electron)

브라우저·Node 설치 없이 실행하는 Windows 앱. 같은 웹 UI 를 앱 내부 로컬 서버로 띄우므로
**USB 업로드(Web Serial)와 P4 WiFi 업로드 모두 동작**한다. 시리얼 포트는 앱의 선택 창에서 고른다.

```
npm install
npm start               # 개발 실행
npm run dist            # dist/ESPFlash-<ver>-portable.exe + ESPFlash-<ver>-setup.exe
```
- `portable.exe`: 설치 없이 바로 실행(첫 실행 시 압축 해제로 몇 초 걸림).
- `setup.exe`: 설치 경로 선택·바탕화면 바로가기.
- 코드 서명 없음 → 처음 실행 시 Windows SmartScreen "추가 정보 → 실행" 필요할 수 있음.

## WiFi 업로드 (P4 전용)

상단 **[WiFi 업로드]** 탭. P4 가 공유기(STA)에 붙어 있고 PC 와 같은 네트워크면 USB 없이 앱 펌웨어를 갱신한다.

1. **P4 네트워크 주소** — IP 입력 후 [연결 확인] (현재 버전·빌드 표시), 또는 [네트워크 검색](PC 의 /24 대역 자동 스캔). 마지막 성공 IP 기억.
2. **앱 펌웨어** — 앱 `.bin` 선택/끌어놓기, 또는 USB 탭 목록(build 폴더)의 앱 사용. esp32p4 앱 이미지인지 검사(부트로더·파티션은 WiFi 불가).
3. **업로드** — 전송 진행률·속도 → P4 검증·슬롯 전환 → 재부팅 후 새 빌드 확인.

동작 방식: 브라우저 → 로컬 `server.js`(`/p4/*` 프록시) → P4 `POST /api/fw_ota`(기존 펌웨어 OTA 라우트, 펌웨어 수정 없음).
P4 라우트에 CORS 가 없고 https 페이지는 http 사설 IP 를 막으므로 **`node server.js` 로 연 페이지에서만** 동작한다(GitHub Pages 불가).
추출·온수 중이면 P4 가 409 로 거부하며, 실패해도 기존 펌웨어는 유지된다. 프록시는 사설 IPv4 만 허용.

## 기본 주소 (flash_args 가 없을 때)

| 대상 | 부트로더 | 파티션 테이블 | otadata | 앱 |
|------|---------|--------------|---------|-----|
| P4 (esp32p4, 32MB) | 0x2000 | 0x8000 | 0x10000 | 0x60000 |
| S3 (esp32s3, 16MB) | 0x0 | 0x8000 | — | 0x10000 |

`merged` 가 들어간 파일명은 0x0 병합 이미지로 취급.

## 참고
- 연결 실패 시: BOOT 버튼을 누른 채 RESET 후 다시 연결.
- 업로드 후 리셋·**RST 리셋** 버튼: RTS 로 EN(RST) 핀을 직접 펄스(DTR=0 유지 → 정상 부팅). esptool-js 0.7.0 의 `after("hard_reset")` 는 RTS 를 올리지 않는 버그가 있어 사용하지 않는다. 연결 없이도 RST 버튼으로 리셋 가능.
- S3 네이티브 USB 는 리셋 후 포트가 재열거되므로 다음 작업 때 포트를 다시 선택한다(P4 CH343 는 같은 포트 유지).
- esptool-js 라이선스: `vendor/esptool-js.LICENSE` (Apache-2.0).
