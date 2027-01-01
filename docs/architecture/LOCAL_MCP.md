# HOP와 rhwp의 로컬 MCP 사용법

**화면에서 편집 중인 문서**를 읽고 편집·저장하려면 HOP에 연결한다. **디스크의 파일**을 경로로 열어 별도로 처리하려면 rhwp를 실행한다. 두 서버는 문서 ID나 실행 취소 기록을 공유하지 않는다.

| 대상 | 서버와 전송 방식 | 권한 |
| --- | --- | --- |
| 열린 창, 미저장 본문 | HOP · Streamable HTTP · `hop_*` | 지정한 창의 문서를 현재 파일이나 새 HWP/HWPX 파일에 저장할 수 있다. 경로로 열 수는 없다. |
| HWP/HWPX 파일 | rhwp · stdio · `hwp_*` | 실행 계정의 파일시스템 권한으로 동작한다. 열린 HOP 창에는 연결되지 않는다. |

## Codex CLI 연결하기

[Codex 공식 MCP 설정](https://developers.openai.com/codex/mcp/)에 따라 필요한 서버만 `~/.codex/config.toml`에 추가한다. 별도 rhwp 서버를 실행하려면 [HOP 개발 환경](../DEVELOPMENT.md)을 준비한다.

### 열린 문서: HOP

**HOP의 MCP 서버는 기본적으로 꺼져 있다.** 켜면 같은 컴퓨터의 다른 프로세스도 인증 없이 미저장 문서를 읽고 편집할 수 있다. **확인 창 없이 현재 파일을 갱신하거나 HOP에 쓰기 권한이 있는 폴더에 새 파일을 만들 수도 있다.** 민감한 문서는 닫고 포트를 외부에 공개하지 않는다. 클라이언트가 문서 내용이나 요청에 넣은 경로를 외부 모델에 보낼 수도 있다.

**버전 안내.** v0.7.0부터 앱에서 로컬 MCP를 켜거나 끄고 설정을 저장할 수 있다. v0.6.0에서는 서버를 켜려면 HOP를 시작할 때 `HOP_MCP=1`을 지정해야 한다.

1. HOP에서 **도구 → 환경 설정 → MCP** 탭을 열고 **로컬 MCP 서버 사용**을 켠다. 앱을 다시 시작할 필요가 없다.
2. 상태가 **실행 중**으로 바뀌면 **주소 복사**를 누르고 아래 `url`에 붙여 넣는다. 예시는 기본 포트 `32145`를 사용한다.
3. 터미널에서 `codex`를 실행하고 `/mcp`로 연결을 확인한다. 작업을 마치면 같은 설정에서 MCP를 끈다.

```toml
[mcp_servers.hop]
url = "http://127.0.0.1:32145/mcp"
```

**적용 범위와 재실행.** 한 창에서 켜거나 끄면 이미 열린 창과 새로 여는 창 모두에 적용된다. 변경은 즉시 저장되므로 환경 설정 창에서 **취소**를 눌러도 되돌아가지 않는다. HOP를 다시 실행하면 마지막으로 저장한 설정을 따른다.

| 저장한 설정 | `HOP_MCP=1`로 시작 | 그 외 |
| --- | --- | --- |
| 없음 | 서버 시작 시도 | 꺼짐 |
| 켜짐 | 서버 시작 시도 | 서버 시작 시도 |
| 꺼짐 | 꺼짐 | 꺼짐 |

**포트 변경.** 다른 프로그램이 포트를 사용 중이면 포트가 비었을 때 MCP 탭에서 다시 시도한다. 다른 포트를 쓰려면 HOP를 완전히 종료하고 `HOP_MCP_PORT`에 사용 가능한 포트 번호(1~65535)를 지정해 다시 실행한다. 예를 들어 macOS·Linux 개발 환경에서는 저장소 루트에서 `HOP_MCP_PORT=32146 pnpm --filter hop-desktop dev`를 실행한다. 서버가 실행되면 새 주소로 Codex의 `url`을 바꾼 뒤 Codex를 다시 시작한다. 켜짐·꺼짐과 달리 사용자 지정 포트는 실행할 때마다 지정한다.

**오류가 나면** 스위치만 보지 말고 실제 실행 상태를 확인한다. 예를 들어 켜짐을 저장했어도 시작할 때 포트가 이미 사용 중이면 **중지됨**으로 표시된다. 저장한 설정을 읽지 못하면 `HOP_MCP=1`이 있어도 서버를 자동으로 시작하지 않는다. 끄기 설정을 저장하지 못해도 서버는 즉시 중지되지만 다음 실행 때 다시 켜질 수 있다. 설정 저장 문제를 해결한 뒤 꺼짐이 유지되는지 확인한다.

### 파일 작업: rhwp

전용 실행기 [scripts/rhwp-mcp.sh](../../scripts/rhwp-mcp.sh)는 저장소에 고정된 rhwp v0.9.1의 `mcp-serve`를 별도 프로세스로 실행한다. HOP 앱이나 `HOP_MCP=1`이 필요 없다. 아래 경로를 실제 저장소의 절대 경로로 바꾼다.

```toml
[mcp_servers.rhwp]
command = "sh"
args = ["/absolute/path/to/hop/scripts/rhwp-mcp.sh"]
```

첫 실행은 Git과 Cargo로 고정 버전의 소스와 의존성을 준비하므로 네트워크 연결과 빌드 시간이 필요할 수 있다. Codex 연결 전에 저장소 루트에서 `sh scripts/rhwp-mcp.sh </dev/null`로 미리 빌드할 수 있다. 이후에는 같은 커밋의 실행 파일을 재사용한다. Windows에서는 Git Bash의 `sh`와 네이티브 Cargo를 사용한다.

프로필을 지정하지 않으면 **도구 정의 184개**(CLI 기반 166개, 세션·워크스페이스용 18개), **리소스 15개**, **프롬프트 2개**를 제공한다. 각각 `tools/list`, `resources/list`, `prompts/list`로 확인한다.

- 파일을 검색하려면 `hwp_search`에 `path`와 `query`를 보낸다. 같은 파일을 반복해서 읽으려면 `hwp_open`이 반환한 `docId`를 `hwp_doc_text`에 전달하고, 작업이 끝나면 `hwp_close`로 닫는다.
- `hwp_ws_*`를 쓰려면 `args` 끝에 `"--workspace", "/absolute/path/to/documents"`를 추가한다. 이 옵션은 다른 경로에 대한 접근을 차단하지 않는다.
- `hwp_export_png`는 목록에 있어도 `native-skia` 빌드에서만 실행된다. 기본 자동 모드는 Skia 없이 빌드할 수 있다. PNG가 필수라면 실행기 환경에 `RHWP_MCP_NATIVE_SKIA=1`을 설정한다.

**stdio는 파일 접근을 제한하는 샌드박스가 아니다.** 신뢰하는 클라이언트에서만 사용한다. 파일로 기록한 결과는 HOP 창의 실행 취소로 되돌릴 수 없다.

## 실시간 도구 14개

먼저 `hop_list_windows`에서 대상 창의 `windowLabel`을 고른다. 문서를 새로 만들거나 가져오면 반환된 `documentId`를 쓰고, 이미 열려 있으면 `hop_get_document`로 확인한다. 문서 정보에는 `pageCount`, `sectionCount`, `dirty`, `canUndo`, `canRedo`도 포함된다.

| 도구 | 인자 | 동작 |
| --- | --- | --- |
| `hop_list_windows` | `{}` | 준비된 편집기 창의 `windows[].windowLabel`을 반환한다. |
| `hop_list_operations` | `{windowLabel,filter?,offset?,limit?}` | 홈에서도 연산을 검색한다. 이름의 일부를 대소문자 구분 없이 찾는다. 기본값은 빈 문자열, 0, 40이며 한 번에 1~100개다. |
| `hop_new_document` | `{windowLabel}` | 빈 홈에서만 새 문서를 만들고 초기화가 끝난 뒤 문서 정보를 반환한다. |
| `hop_import_document` | `{windowLabel,format,data}` | 빈 홈에서만 HWP/HWPX 바이트를 새 미저장 문서로 가져온다. |
| `hop_get_document` | `{windowLabel}` | 현재 문서 정보를 반환한다. 열린 문서가 없으면 오류다. |
| `hop_read_text` | `{windowLabel,documentId,section?,startParagraph?,paragraphCount?}` | 본문을 문단 단위로 읽는다. 기본값은 0, 0, 20이며 1~100문단, 최대 65,536개 유니코드 스칼라 값까지다. |
| `hop_insert_text` | `{windowLabel,documentId,text}` | 선택 영역이 없는 일반 본문 커서에 빈 문자열이 아닌 텍스트를 넣는다. 최대 100줄, UTF-8 기준 16,384바이트다. |
| `hop_query` | `{windowLabel,documentId,operation,params?}` | 조회 연산 한 건을 실행해 문서 정보와 `result`를 반환한다. |
| `hop_edit` | `{windowLabel,documentId,operation,params?}` | 편집 연산 한 건을 실행해 갱신된 문서 정보와 `result`를 반환한다. |
| `hop_batch` | `{windowLabel,documentId,operations}` | 편집 연산 1~32개를 순서대로 실행한다. 결과는 `results` 배열이며 한 번에 실행 취소한다. |
| `hop_undo` | `{windowLabel,documentId}` | 현재 문서에서 직전 편집 한 건을 취소한다. |
| `hop_redo` | `{windowLabel,documentId}` | 취소한 편집 한 건을 다시 실행한다. |
| `hop_save` | `{windowLabel,documentId}` | 현재 문서에 연결된 HWP/HWPX 파일에 저장한다. |
| `hop_save_as` | `{windowLabel,documentId,path}` | 새 파일에 저장하고 같은 문서 ID를 그 파일에 연결한다. |

### 문서 연산 407개: 조회 194개, 편집 213개

연산은 별도 MCP 도구가 아니다. `hop_query`로 검색·표 구조 조회·쪽 렌더링·내보내기를, `hop_edit` 또는 `hop_batch`로 텍스트·서식·표·그림·차트 편집을 요청한다. 내부 클립보드, 파일 경로, 렌더러 설정, 실행 취소 기록을 직접 다루는 메서드는 [제외 목록](../../apps/studio-host/src/host/mcp-catalog-data/exclusions.json)에 사유와 함께 기록한다.

`hop_list_operations`에 `{"windowLabel":"main","filter":"createTable"}`을 보내면 전체 개수(`total`)와 연산 목록(`operations`)을 받는다. 같은 필터로 다음 목록을 읽으려면 `nextOffset`을 `offset`으로 넘긴다. 마지막에는 `nextOffset`이 `null`이다.

- 각 항목에는 `name`, `mode`(`query` 또는 `edit`), `parameters`, `returns`, `description`이 있다. `params`에는 `parameters`에 나온 이름과 타입을 그대로 쓴다([HwpDocument 선언](../../apps/studio-host/vendor/rhwp-core/rhwp.d.ts)). `optional: true`인 인자는 생략할 수 있다. `params`의 기본값은 `{}`다.
- `Ex` 연산은 **`params.options_json` 안에 넣을 키**도 알려 준다. `options.required`는 필수 키, `options.optional`은 선택 키다. `options.exactlyOneOf`가 있으면 그중 하나만 지정한다. 예를 들어 `createTableEx`는 `sectionIdx`, `paraIdx`, `charOffset`, `rowCount`, `colCount`가 필수이고 `treatAsChar`, `colWidths`, `rowHeights`는 선택이다.
- 문자열 인자 중 이름이 `json`이거나 `_json`으로 끝나면 JSON 객체나 JSON 문자열을 받는다. `Uint8Array` 입출력에는 표준 Base64 문자열을 쓴다.

### 예시: 제목에 서식을 적용하고 표 채우기

빈 문서에서 아래 도구에 순서대로 인자를 보낸다. `main`과 `<ID>`는 실제 창 이름과 문서 ID로 바꾼다. 위치는 0부터 센다.

1. **`hop_batch`**: 첫 문단에 “예산”을 넣고 두 글자에 굵은 파란색 18pt 서식을 적용한다. 두 연산은 한 번에 실행 취소할 수 있다.

   ```json
   {"windowLabel":"main","documentId":"<ID>","operations":[
     {"operation":"insertText","params":{"section_idx":0,"para_idx":0,"char_offset":0,"text":"예산"}},
     {"operation":"applyCharFormat","params":{"sec_idx":0,"para_idx":0,"start_offset":0,"end_offset":2,
       "props_json":{"bold":true,"fontSize":1800,"textColor":"#1D5599"}}}
   ]}
   ```

2. **`hop_edit`**: 제목 뒤에 2행 2열 표를 만든다.

   ```json
   {"windowLabel":"main","documentId":"<ID>","operation":"createTable",
    "params":{"section_idx":0,"para_idx":0,"char_offset":2,"row_count":2,"col_count":2}}
   ```

3. **`hop_edit`**: 첫 셀에 “합계”를 넣는다. 앞 단계의 `result.paraIdx`와 `result.controlIdx`를 각각 `parent_para_idx`와 `control_idx`로 쓴다. 아래는 두 값이 1과 0인 경우다.

   ```json
   {"windowLabel":"main","documentId":"<ID>","operation":"insertTextInCell",
    "params":{"section_idx":0,"parent_para_idx":1,"control_idx":0,"cell_idx":0,
              "cell_para_idx":0,"char_offset":0,"text":"합계"}}
   ```

4. **`hop_query`**: 같은 위치에서 `getTextInCell`을 호출한다. 위 `params`에서 `"text":"합계"`를 `"count":2`로 바꾸면 `result`로 “합계”가 돌아온다.

### 현재 문서 저장하기

새 문서나 바이트로 가져온 문서는 먼저 `hop_save_as`를 쓴다. 다음은 MCP의 `tools/call`에 보낼 `params` 예시다. 창 이름과 문서 ID를 확인하고, 기존 폴더 안에 아직 없는 파일의 절대 경로를 지정한다. 확장자가 저장 형식을 결정한다.

```json
{"name":"hop_save_as","arguments":{"windowLabel":"main","documentId":"<ID>","path":"/Users/me/Documents/예산.hwpx"}}
```

이후 같은 문서를 편집한 뒤에는 경로 없이 `hop_save`를 호출한다. HOP에서 연 기존 파일도 이 방식으로 저장한다.

```json
{"name":"hop_save","arguments":{"windowLabel":"main","documentId":"<ID>"}}
```

- 두 도구 모두 현재 편집 내용을 대화상자 없이 저장한다. 성공하면 창 제목과 미저장 표시가 갱신되고, 응답은 문서 정보와 `format`(`hwp` 또는 `hwpx`)만 담는다. 경로는 반환하지 않는다.
- `hop_save_as`는 현재 파일을 포함해 기존 파일을 덮어쓰지 않는다. `hop_save`는 연결된 파일이 외부에서 변경되거나 사라지면 거부한다. 암호로 보호된 문서나 내보내기에서 내용 손실이 감지된 문서는 두 도구 모두 저장하지 않는다.
- `hop_undo`로 디스크의 저장을 취소할 수는 없다. 저장 요청이 시간 초과되면 다시 호출하기 전에 파일과 편집기의 상태를 확인한다.

### 실행 취소와 오류 처리

- `replaceAll`이 일치하는 텍스트를 찾지 못하면 `result.count`는 0이고 미저장 표시와 실행 취소·다시 실행 기록은 바뀌지 않는다. `applyTemplateOperation`의 미리 보기(`dryRun: true`)와 셀에 결과를 쓰지 않는 표 계산도 마찬가지다. `hop_batch`에 실제 편집이 하나라도 있으면 한 건으로 기록한다.
- 편집 중 오류가 나면 편집 전 스냅샷으로 복구를 시도한다. **화면 갱신에 실패하면 문서가 복구돼도 기존 다시 실행 기록은 사라질 수 있다.** rhwp 편집기가 화면을 갱신하기 전에 새 편집을 기록하면서 다시 실행 기록을 지우기 때문이다.
- 복구 실패나 시간 초과가 발생하면 같은 요청을 곧바로 다시 보내지 않는다. 본문과 `hop_get_document`의 `dirty`, `canUndo`, `canRedo`를 먼저 확인한다.

### 문서 전달과 제한

- `hop_query`로 `exportHwp` 또는 `exportHwpx`를 호출하면 파일을 저장하지 않고 `result`에 Base64 바이트를 반환한다. `WithReport` 버전은 `{bytes,contentLoss}`를 반환한다.
- **출력에만 암호를 설정할 수 있다.** `exportHwpWithPassword`와 `exportHwpxWithPassword`는 `params.password`를 받는다. 손실 보고서도 필요하면 `exportHwpWithPasswordAndReport` 또는 `exportHwpxWithPasswordAndReport`를 쓴다. 암호가 MCP 클라이언트의 대화 기록·도구 호출 내역이나 외부 모델에 노출될 수 있으므로 실제 암호를 채팅에 입력하지 않는다.
- 네이티브 결과를 HOP로 옮기려면 클라이언트가 파일 바이트를 읽어 `hop_import_document`에 `format: "hwp"` 또는 `"hwpx"`와 Base64 문자열 `data`를 보낸다. 디코딩 후 최대 8 MiB다. 경로와 데이터 URL은 받지 않는다. **암호로 보호된 문서는 가져올 수 없으며** 암호 입력 창도 띄우지 않는다. 원본 파일과 연결되지 않으므로 덮어쓰지 않는다.
- HTTP 요청 본문은 12 MiB, 편집기가 반환하는 JSON 결과는 16 MiB까지다. 1 MiB가 넘는 결과는 MCP 응답의 `structuredContent`에서 읽는다. 긴 본문은 `hop_read_text`의 `nextParagraph`를 같은 구역의 `startParagraph`로 넘겨 이어 읽는다. 한 문단이 제한보다 길면 `getTextRange`로 나눠 읽는다.
- 편집 전 선택 영역을 해제하고 본문에 커서를 둔다. 표·개체 선택, 필드 편집, 대화상자나 다른 문서 작업 때문에 요청이 거부될 수 있다. 창이나 문서를 바꾸면 ID를 다시 확인한다.

## 구현과 검증

**권한 경계.** 미저장 편집은 Studio 웹뷰에만 있다. HOP는 파일 서버와 자동으로 동기화하지 않는다. HTTP 서버는 `127.0.0.1`에서만 요청을 받는다. `Origin`이나 `Sec-Fetch-Site`가 있거나 `Host`가 설정된 주소·포트와 다르면 거부한다. 파일 경로는 `hop_save_as`의 새 저장 대상에만 지정할 수 있다. 임의 스크립트 실행이나 네이티브 명령 호출을 허용하지 않으며 문서 내용과 비밀 정보를 로그에 남기지 않는다.

**설정 IPC.** Tauri 명령 `get_mcp_settings()`와 `set_mcp_enabled({ enabled: boolean })`의 반환 형식은 다음과 같다. 상태가 바뀌면 모든 창에 같은 내용을 `hop-mcp-settings-changed` 이벤트로 보낸다. 새 창은 조회 명령으로 현재 상태를 확인한다.

```ts
interface McpSettings {
  enabled: boolean; // 켜짐·꺼짐 설정값
  running: boolean; // 실제 서버 실행 여부
  port: number | null; // 설정한 포트 번호. 유효하지 않으면 null
  error: 'portUnavailable' | 'invalidPort' | 'readFailed' | 'saveFailed' | null;
}
```

**저장 위치.** 현재 컴퓨터의 사용자별 앱 데이터 폴더(`app_local_data_dir()`)에 `mcp-settings.json`을 만들고 `enabled`만 저장한다. Windows에서는 로밍 프로필 폴더가 아닌 로컬 앱 데이터 폴더(`%LOCALAPPDATA%`) 아래에 저장한다.

**오류 코드.** `portUnavailable`은 포트를 열지 못했다는 뜻이고, `invalidPort`는 포트 번호가 잘못됐다는 뜻이다. `readFailed`와 `saveFailed`는 문서가 아니라 MCP 설정을 읽거나 저장하지 못했다는 뜻이다.

**요청 전달.** 웹뷰는 `register_mcp_editor`로 창별 전용 `tauri::ipc::Channel`을 등록한다. Rust는 지정한 창에만 `{requestId,tool,arguments,expiresAt}`을 보낸다. 편집기는 만료 시각(Unix 밀리초), 창과 문서 ID, 편집 상태, 허용된 연산과 인자를 확인한다. 웹뷰가 `complete_mcp_request`로 `{requestId,result,error}`를 보내면 Rust는 요청 ID와 응답 창을 대조한다. 편집을 자동으로 재시도하지 않는다.

**검증.** 출시 전 macOS·Windows·Linux에서 두 서버를 각각 점검한다.

- 실시간 편집·저장: 격리된 HOP에서 서버가 실행 중이고 `main` 창이 빈 홈일 때만 실제 포트에 맞춰 `HOP_MCP=1 HOP_MCP_PORT=32145 sh tests/local-mcp-smoke.sh --empty-main`을 실행한다. 여기서 `HOP_MCP=1`은 스크립트 실행 조건일 뿐 이미 실행 중인 앱의 서버를 켜지 않는다. 실행 중 직접 편집하지 않는다. `curl`과 `jq`로 임시 폴더에 두 형식을 각각 최초 저장·수정 저장하고, 매번 별도 rhwp 실행기로 다시 읽는다. 기존 파일 덮어쓰기와 외부 변경 거부도 확인한다. 종료 시 임시 파일만 삭제하므로 열린 테스트 문서는 저장하지 않고 닫는다.
- 파일 작업: `sh tests/rhwp-mcp-smoke.sh`로 도구·리소스·프롬프트 목록과 임시 사본의 편집·저장·다시 열기를 확인한다.
- 수식 표시: macOS에서 `insertEquation`으로 넣은 `a^2 + b^2 = c^2`를 HWP로 저장하고 다시 열어 변수·연산자와 위첨자를 확인했다. [글꼴 대체 방식과 검증 범위](LOCAL_FONTS.md#확인한-사례와-한계)를 참고한다.

### 앱에서 로컬 MCP 켜고 끄기 — Problem 1-Pager

**배경과 문제.** HOP v0.6.0에서는 시작할 때만 `HOP_MCP=1`을 확인했다. 사용자가 앱 안에서 서버를 켜거나 작업 직후 끌 수 없었다.

**목표.** 기본값은 꺼짐으로 유지한다. 한 창에서 설정을 바꾸면 앱을 다시 시작하지 않아도 열린 모든 창과 이후 여는 창에 적용한다. 다음 실행 때는 저장한 켜짐·꺼짐 값을 우선하고, 저장값이 없을 때만 `HOP_MCP=1`을 따른다.

**제약과 제외 범위.** `HOP_MCP_PORT`와 기존 로컬 요청 검사를 유지한다. 인증 토큰을 추가하지 않는다. 편집기 등록 IPC, rhwp 업스트림과 별도 파일 서버, 빌드·배포·버전은 변경하지 않는다.

**구현.** Rust가 앱 전체의 설정 저장과 서버 시작·중지를 맡는다. TypeScript 설정 화면은 선택한 값과 실제 실행 상태를 구분하고 오류, 인증 없는 읽기·편집·저장 권한, 복사할 연결 주소를 표시한다. 켜기에 실패하면 성공으로 표시하지 않는다. 끄기 설정을 저장하지 못해도 서버는 중지한다.

**검증과 복구.** macOS·Windows·Linux에서 격리된 테스트 앱으로 기본값, 여러 창의 상태와 실제 연결, 포트 충돌을 확인한다. 켠 뒤 환경 변수 없이 다시 실행하고, 끈 뒤에는 `HOP_MCP=1`로 다시 실행해 각각 켜짐과 꺼짐이 유지되는지 확인한다. 문제가 생기면 서버를 끄고 `HOP_MCP`를 해제한 뒤 이번 변경만 되돌린다.

### 저장·내보내기 후 줄 배치 경고 — Problem 1-Pager

**배경과 목표.** 합성 예제를 원본 엔진으로 다시 열면 `getValidationWarnings`에서 `LinesegArrayEmpty`가 HWP는 책갈피 문단 1건, HWPX는 같은 문단과 표 안의 9개 셀에서 총 10건 발생한다. 두 형식 모두 실제 배치에 맞는 줄 정보를 파일에 기록해 경고의 원인을 없앤다.

**구현과 제약.** HOP의 저장·내보내기 경로에서 줄 정보가 누락되는 지점을 찾고, 출력용 사본에서 필요한 문단의 줄 배치를 계산해 직렬화한다. 경고를 숨기거나 열려 있는 문서와 편집 이력을 변경하지 않는다. 원본 예제와 `third_party/rhwp`는 그대로 둔다.

**검증과 복구.** HWP와 HWPX를 각각 새 파일로 저장하고 원본 엔진과 격리된 HOP에서 다시 연다. 두 경로에서 줄 배치 경고가 0건이고 새 경고가 없는지 확인한다. 저장 전후 스크린샷을 비교해 본문 줄바꿈, 책갈피 위치, 표의 9개 셀과 수식을 검수하고 회귀 테스트를 추가한다. 검증에 실패한 출력은 원본을 대체하지 않는다.

**검수 결과와 적용 범위.** macOS HOP에서 같은 예제의 HWP와 HWPX를 다시 열어 각각 1건과 10건이던 경고가 모두 0건으로 줄었음을 확인했다. 다시 저장한 결과도 각 첫 저장본과 바이트 단위로 일치했다. 보정은 HOP의 HWP 저장과 라이브 MCP의 HWP·HWPX 내보내기에 적용한다. 페이지를 넘는 누적 좌표 등 안전하게 복원할 수 없는 경우에는 기존 출력 바이트를 유지한다. 별도 실행하는 rhwp 파일 서버와 이미 열린 문서의 검사 결과는 바꾸지 않는다.

### 실시간 MCP의 문서 저장 — Problem 1-Pager

**배경과 목표.** 기존 실시간 도구는 변경 내용을 Base64로 내보낼 수 있었지만 현재 문서를 파일에 저장하려면 사용자가 직접 저장 명령을 실행해야 했다. 대화상자 없이 `hop_save`로 연결된 HWP·HWPX 파일에 저장하고, `hop_save_as`로 새 절대 경로에 저장한 뒤 같은 문서 ID를 새 파일에 연결한다.

**제약과 구현.** 기존 요청 큐에서 창과 문서 ID를 확인하고, Studio 웹뷰가 현재 WASM 문서를 대상 형식으로 내보낸다. Rust의 `save_mcp_document`가 문서 버전과 파일 상태를 검증한 뒤 원자적으로 저장한다. 다른 이름으로 저장할 때 기존 파일을 덮어쓰지 않으며 외부 변경, 암호 보호, 알려진 내용 손실이 있으면 거부한다. 성공한 뒤에만 창 제목과 미저장 상태를 갱신하고 경로 없이 문서 정보와 형식만 반환한다. GUI 저장 절차, rhwp stdio 서버와 업스트림은 변경하지 않는다.

**검증과 복구.** TypeScript·Rust 테스트와 격리된 HTTP 실앱 시험으로 두 형식의 최초 저장, 후속 저장, 다시 열기, ID 유지, 미저장 상태와 실패 시 파일 보존을 확인한다. 문제가 생기면 두 도구와 전용 IPC를 제거하고 기존 GUI 저장을 사용한다.
