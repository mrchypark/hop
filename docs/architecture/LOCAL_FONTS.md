# 로컬 폰트 해석 규칙

HOP는 `third_party/rhwp`를 수정하지 않고, 데스크톱 셸과 studio host override에서 로컬 폰트 해석을 소유한다.

## 목표

- 실제 OS 설치 폰트가 있으면 HOP 번들 substitute보다 우선한다.
- 지원된 로컬 파일 기반 폰트는 repo나 릴리즈에 번들하지 않고도 editor/PDF export에서 같은 규칙으로 해석한다.
- proprietary 폰트 바이너리를 업로드, 로그 출력, 번들링하지 않는다.

## 해석 순서

1. system-installed 폰트
2. 지원된 file-backed 폰트
3. HOP 번들 substitute 웹폰트

`apps/desktop/src-tauri/src/font_catalog.rs`가 native font catalog와 추가 스캔 루트를 소유한다. `apps/studio-host/src/core/local-fonts.ts`는 이 catalog를 읽어 webview에서 필요한 file-backed 폰트만 `FontFace`로 등록한다. `apps/studio-host/src/core/font-loader.ts`는 실제 사용 가능한 폰트 집합을 기준으로 substitute `@font-face`를 다시 계산한다.

## 지원 스캔 루트

기본 system font directory는 `fontdb.load_system_fonts()`에 맡긴다. 추가 스캔은 HOP가 소유하는 bounded roots만 허용한다.

- macOS: `~/Library/Fonts`
- Linux: `~/.local/share/fonts`, `~/.fonts`, 필요 시 `/mnt/c/Windows/Fonts`
- Windows per-user: `%LOCALAPPDATA%/Microsoft/Windows/Fonts`

`%ProgramFiles%/Hnc/Office*/HOffice*/Shared/TTF` 같은 Windows Hancom vendor root는 의도적으로 스캔하지 않는다. proprietary Hancom/Human 폰트명을 참조하는 문서는 HOP substitute 폰트로 렌더링하지만, 해당 로컬 vendor 폰트 바이너리를 authoring 폰트로 노출하지 않는다.

## 보안 및 라이선스 경계

- font file bytes는 현재 머신에서만 읽고, editor webview 등록에만 사용한다.
- file-backed font read는 지원된 스캔 루트 내부와 허용 확장자(`ttf`, `otf`, `ttc`, `otc`, `woff`, `woff2`)로 제한한다.
- proprietary font file path나 bytes를 telemetry, logs, release artifacts에 남기지 않는다.
- proprietary Hancom/Human family name은 authoring 폰트 목록에서 제외하고, 새 글자 서식 적용이나 HTML 붙여넣기 시 HOP-safe substitute family로 정규화한다.
- HOP repo에는 오픈 라이선스 substitute 폰트만 유지한다.

## Editor / PDF 일관성

- editor: `list_local_fonts` + `read_local_font` Tauri command를 통해 system-installed / file-backed 폰트를 구분하고 필요 시 lazy load한다.
- PDF export: `font_catalog::pdf_font_dirs(app)`가 같은 추가 스캔 루트와 번들 `fonts/pdf`를
  공유 Rust adapter에 전달한다. upstream PDF 변환기가 font database를 구성한다.
- 한국어 system font가 없는 환경에서도 PDF 텍스트를 보존하도록 Noto Sans KR TTF와 OFL을
  함께 패키징한다. 폰트 소스는 고정 upstream의 `ttfs/opensource`이며 Tauri resource API로 찾는다.

이 규칙 덕분에 upstream `rhwp`를 건드리지 않고도 editor와 PDF export가 같은 high-level font discovery policy를 따른다.

## 수식 글리프 대체 — Problem 1-Pager

- **배경과 문제:** Canvas2D는 일부 수식을 `HyhwpEQ`·`HancomEQN` 전용 문자 코드로 그린다. 원본 글꼴이 없으면 번들 Latin Modern Math도 이 코드를 그대로 읽지 못해 변수·숫자·연산자가 네모로 보인다.
- **목표:** 원본 글꼴을 우선하고, 없을 때만 고정된 rhwp의 수식 문자 대응표에 따라 일반 유니코드로 표시한다. 엔진이 정한 위치, 크기, 기울기를 유지한다.
- **제외 범위와 제약:** 문서 데이터, 본문 사용자 정의 문자, PDF 변환, OS 글꼴, upstream 소스는 바꾸지 않는다. 새 글꼴 파일을 배포하지 않는다.
- **구현:** `font-loader.ts`가 기존 번들 글꼴 `LatinModernMath-Regular.woff2`를 미리 로드한다. `src/upstream/equation-canvas.ts`는 페이지 전체 또는 일부를 그리는 동안에만 해당 Canvas2D 컨텍스트에 대체 규칙을 적용한다. 전역 프로토타입은 수정하지 않는다.
- **복구:** 문제가 있으면 HOP의 Canvas2D 어댑터 연결과 수식 글꼴 미리 로드 설정만 되돌린다. 문서 변환이나 재저장은 필요 없다.

### 확인한 사례와 한계

macOS 독립 실행형 HOP에서 `insertEquation`으로 넣은 `a^2 + b^2 = c^2`를 HWP로 저장하고 다시 열어 확인했다. 수정 전에는 여덟 글리프가 모두 가위표가 든 네모로 보였다. 수정 후에는 변수, 덧셈 기호, 등호가 읽히고 세 개의 2가 위첨자로 표시됐다.

`src/host/equation-renderer.test.ts`는 매번 빈 문서에 같은 수식을 삽입하고 번들 WASM이 Canvas2D에 전달하는 문자와 글자 크기를 검사한다. 로컬 글꼴이 감지된 경우와 본문 사용자 정의 문자를 건드리지 않는지도 검사한다. 이 테스트는 실제 화면의 픽셀을 비교하지 않는다.

대체 대상은 rhwp 0.9.1이 두 수식 글꼴로 한 글자씩 그리는 코드 중 대응표에 있는 문자뿐이다. 알 수 없는 코드와 감지된 원본 글꼴은 그대로 둔다. 원본 글꼴과 획 모양이 완전히 같지는 않다. rhwp를 갱신할 때는 수식 코드와 그리기 방식이 바뀌었는지 확인한다. 이번 화면 검증 범위에는 Windows·Linux, HWPX 재열기, PDF·SVG 출력이 포함되지 않는다.
