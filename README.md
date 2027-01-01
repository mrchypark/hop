# HOP

**HOP is Open HWP**

이 저장소는 [원본 HOP(golbin/hop)](https://github.com/golbin/hop)에서 분리한 **mrchypark/hop** 포크입니다. 원본과 별도로 배포합니다.

HOP는 HWP/HWPX 문서를 보고 편집할 수 있는 오픈소스 macOS, Windows, Linux용 데스크탑 앱입니다.

문서 파싱과 렌더링의 기반은 [rhwp](https://github.com/edwardkim/rhwp)를 사용합니다. HOP는 그 위에 얇게 껍데기를 씌운 앱입니다. rhwp가 제공하는 기능을 바탕으로 파일 열기, 저장, PDF 내보내기, 인쇄, 파일 연결 같은 OS 통합 기능을 제공합니다.

![HOP editor](assets/screenshots/hop-editor.webp)

## 할 수 있는 일

현재 HOP는 다음 흐름을 지원합니다.

* HWP/HWPX 문서 열기
* HWP 문서 저장, 다른 이름으로 저장
* PDF로 내보내기
* 인쇄 다이얼로그 열기
* 파일 드래그 앤 드롭으로 열기
* `.hwp`, `.hwpx` 파일 연결
* 여러 창에서 문서 열기
* macOS Finder의 Quick Look 미리보기·썸네일
* 글꼴·글자색 팔레트, 최근 사용한 색, 여러 쪽 모아 보기
* [로컬 MCP로 열린 문서 편집·저장하기(HOP)와 파일 처리하기(rhwp)](docs/architecture/LOCAL_MCP.md)

HOP의 로컬 MCP는 기본적으로 꺼져 있습니다. v0.7.0부터 **도구 → 환경 설정 → MCP**에서 켜거나 끌 수 있습니다. 변경 사항은 모든 창에 즉시 적용되고, 같은 컴퓨터에서 앱을 다시 실행해도 선택이 유지됩니다.

MCP를 켜면 같은 컴퓨터의 다른 프로그램도 인증 없이 저장하지 않은 문서까지 읽고 편집·저장할 수 있습니다. 작업을 마치면 꺼 주세요.

## 다운로드와 업데이트

[포크 최신 릴리스](https://github.com/mrchypark/hop/releases/latest)에서 운영체제와 CPU에 맞는 설치 파일을 받으세요. 제공되는 파일과 SHA-256 체크섬은 해당 릴리스의 첨부 파일에서 확인할 수 있습니다.

**자동 업데이트를 사용하지 않습니다.** 새 버전은 [포크 릴리스 목록](https://github.com/mrchypark/hop/releases)에서 직접 내려받아 설치하세요. 원본용 Homebrew·AUR 패키지는 이 포크의 배포 경로가 아닙니다.

## 설치 유의사항

### macOS

Apple Silicon은 arm64, Intel은 x64용 `.dmg`를 선택하세요. 포크 빌드는 Apple Developer ID 서명과 공증을 거치지 않아 macOS에서 실행을 차단할 수 있습니다.

### Windows

Windows x64용 `.msi`는 서명되지 않아 Edge나 Windows SmartScreen에서 경고가 뜰 수 있습니다.

### Linux

Linux에서는 배포판에 맞는 네이티브 패키지를 우선 사용해 주세요. arm64 Linux는 Ubuntu/Debian 계열 `.deb`를 먼저 지원합니다.

0.5.2부터 AppImage는 시스템의 **WebKitGTK 4.1 런타임**을 우선 사용해 배포판의 입력기·그래픽 드라이버와 호환되도록 합니다. 시스템 런타임이 없으면 기존 번들 런타임으로 실행합니다. 한글 입력기 호환성 문제가 있다면 Ubuntu/Debian에서는 `sudo apt install libwebkit2gtk-4.1-0`으로 시스템 런타임을 준비해 주세요. AppImage와 KDE Wayland에서는 XWayland를 사용할 수 있을 때 X11을 기본으로 선택합니다. Wayland를 직접 사용하려면 `GDK_BACKEND=wayland`를 지정할 수 있습니다.

## 개발하기

개발 환경 준비, 실행 명령, 프로젝트 구조, `rhwp`와의 관계는 [개발 문서](docs/DEVELOPMENT.md)에 정리해 두었습니다.

## Credits

HOP는 [rhwp](https://github.com/edwardkim/rhwp)를 기반으로 합니다. HWP 엔진을 공개해 주신 개발자분께 감사드립니다.

본 제품은 한컴의 HWP 문서 파일(.hwp) 공개 문서를 참고하여 개발하였습니다.

License: MIT
