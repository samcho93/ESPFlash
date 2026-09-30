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
| 1. 대상·시리얼 | P4 / S3 선택, 통신 속도, 포트 선택·연결(자동 부트모드 진입 → 스텁 업로드). 칩·기능·MAC·플래시 용량 표시, **대상 칩 불일치 시 차단** |
| 2. 펌웨어 읽기 | `build/` 폴더 열기(또는 드래그) → `flash_args` 로 주소 자동 설정, `flasher_args.json` 으로 대상 자동 선택. 개별 `.bin` 추가 시 파일명·헤더로 주소 추정. 이미지 헤더 분석(칩 ID·앱 이름/버전/빌드일·파티션 테이블), 4KB 정렬·영역 겹침·용량 초과·칩 불일치 검사 |
| 3. 업로드 | 압축 전송, MD5 검증, 전체 지우기, flash mode/freq/size(기본 keep), 파일별·전체 진행 막대·속도·남은 시간·단계 목록, 완료 후 하드 리셋 |
| 4. 메모리 덤프 | 장치 플래시 임의 영역 읽기(프리셋: 부트로더·파티션 테이블·장치 파티션), 파티션 테이블 파싱, hex 뷰어(4KB 페이지·주소 이동), `.bin` 저장. **업로드 후 리드백 비교** / 파일별 ⇄ 로 장치 내용과 바이트 비교(불일치 강조) |

## 기본 주소 (flash_args 가 없을 때)

| 대상 | 부트로더 | 파티션 테이블 | otadata | 앱 |
|------|---------|--------------|---------|-----|
| P4 (esp32p4, 32MB) | 0x2000 | 0x8000 | 0x10000 | 0x60000 |
| S3 (esp32s3, 16MB) | 0x0 | 0x8000 | — | 0x10000 |

`merged` 가 들어간 파일명은 0x0 병합 이미지로 취급.

## 참고
- 연결 실패 시: BOOT 버튼을 누른 채 RESET 후 다시 연결.
- S3 네이티브 USB 는 리셋 후 포트가 재열거되므로 다음 작업 때 포트를 다시 선택한다.
- esptool-js 라이선스: `vendor/esptool-js.LICENSE` (Apache-2.0).
