#!/bin/sh
# Run manually on an isolated empty main. Saves only in a private temporary directory.
set -eu
export LC_ALL=C

fail() { printf 'HOP MCP: %s\n' "$1" >&2; exit 1; }
[ "$#" = 1 ] && [ "$1" = --empty-main ] || fail 'usage: sh tests/local-mcp-smoke.sh --empty-main'
[ "${HOP_MCP-}" = 1 ] || fail 'set HOP_MCP=1 and use only an isolated HOP'
port=${HOP_MCP_PORT:-32145}
case "$port" in *[!0-9]*|??????*|0*) fail 'invalid port' ;; esac
[ "$port" -le 65535 ] || fail 'invalid port'

# Ignore curlrc and proxies. Never follow redirects.
post() {
  body=$1
  shift
  curl -q --noproxy '*' --fail --silent --show-error --connect-timeout 2 --max-time "$request_timeout" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H "MCP-Protocol-Version: $version" "$@" --data-binary "$body" "http://127.0.0.1:$port/mcp"
}

id=0
request_timeout=15
version=2025-06-18
rpc() {
  id=$((id + 1))
  payload=$(jq -cn --arg method "$1" --argjson id "$id" --argjson params "$2" \
    '{jsonrpc:"2.0",id:$id,method:$method,params:$params}')
  reply=$(post "$payload") || fail "$1 HTTP"
  result=$(printf '%s' "$reply" | jq -ce --argjson id "$id" \
    'select(.jsonrpc=="2.0" and .id==$id and .error==null) | .result | objects') || fail "$1 RPC"
}

tool() {
  params=$(jq -cn --arg name "$1" --argjson args "$2" '{name:$name,arguments:$args}')
  rpc tools/call "$params"
  case "$1" in
    hop_save|hop_save_as)
      printf '%s' "$result" | jq -e 'tostring | test("hop-fixture|hop-save\\.") | not' >/dev/null || fail 'save path disclosed' ;;
  esac
  if [ -n "${3-}" ]; then
    printf '%s' "$result" | jq -e --arg reason "$3" '.isError == true and .content[0].text == $reason' >/dev/null || fail "$1: expected $3"
    return
  fi
  data=$(printf '%s' "$result" | jq -ce 'select(.isError != true) |
    .structuredContent | objects') || fail "$1 failed"
}

rpc initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"hop-smoke","version":"1"}}'
printf '%s' "$result" | jq -e --arg v "$version" '.protocolVersion==$v and .capabilities.tools!=null' >/dev/null || fail initialize
status=$(post '{"jsonrpc":"2.0","method":"notifications/initialized"}' -o /dev/null -w '%{http_code}')
[ "$status" = 202 ] || fail 'notifications/initialized'
rpc tools/list '{}'
printf '%s' "$result" | jq -e '([ "hop_list_windows","hop_get_document","hop_new_document","hop_import_document",
  "hop_read_text","hop_insert_text","hop_undo","hop_redo","hop_list_operations","hop_query","hop_edit","hop_batch",
  "hop_save","hop_save_as" ]
  - [.tools[].name]) == []' >/dev/null || fail 'missing tools'

deadline=$(jq -n 'now + 20')
while :; do
  request_timeout=$(jq -en --argjson deadline "$deadline" '($deadline - now) | floor | select(. > 0)') || fail 'no main window after 20s'
  tool hop_list_windows '{}'
  printf '%s' "$data" | jq -e 'any(.windows[]; .windowLabel=="main")' >/dev/null && break
  sleep 1
done
request_timeout=15
main='{"windowLabel":"main"}'
tool hop_get_document "$main" 'No open document.'
tool hop_list_operations '{"windowLabel":"main","filter":"GETTEXTRANGE","limit":100}'
printf '%s' "$data" | jq -e 'any(.operations[]; .name=="getTextRange" and .mode=="query" and
  [.parameters[].name]==["section_idx","para_idx","char_offset","count"] and
  all(.parameters[]; .type=="number") and .returns=="string")' >/dev/null || fail 'getTextRange signature'
tool hop_new_document "$main"
target=$(printf '%s' "$data" | jq -ce 'select(.documentId | strings | length>0) |
  {windowLabel:"main",documentId}') || fail 'no new document ID'
tool hop_get_document "$main"
printf '%s' "$data" | jq -e --argjson t "$target" '.documentId==$t.documentId' >/dev/null || fail 'document changed'
stale=$(printf '%s' "$target" | jq -c '.documentId += "-stale"')
tool hop_read_text "$stale" 'Document changed.'

check_text() {
  tool hop_read_text "$target"
  printf '%s' "$data" | jq -e --arg text "$1" --argjson t "$target" \
    '.documentId==$t.documentId and [.paragraphs[].text]==[$text]' >/dev/null || fail 'unexpected body'
}

sample='한글 테스트'
check_text ''
insert=$(printf '%s' "$target" | jq -c --arg text "$sample" '. + {text:$text}')
tool hop_insert_text "$insert"
printf '%s' "$data" | jq -e '.dirty == true and .canUndo == true' >/dev/null || fail 'expected dirty and canUndo after insert'
tool hop_new_document "$main" 'New documents require an empty home screen.'
# The occupied window must reject import before decoding even a synthetic header.
tool hop_import_document '{"windowLabel":"main","format":"hwp","data":"0M8R4KGxGuE="}' 'New documents require an empty home screen.'
check_text "$sample"
tool hop_undo "$target"
check_text ''
tool hop_redo "$target"
check_text "$sample"
tool hop_undo "$target"
check_text ''

# Only the fresh, explicitly created fixture above may receive edits.
document_call() {
  args=$(jq -cn --argjson t "$target" --argjson call "$2" '$t + $call')
  tool "$1" "$args"
  printf '%s' "$data" | jq -e --argjson t "$target" '.documentId==$t.documentId' >/dev/null || fail "$1 document changed"
}

document_call hop_query '{"operation":"getSectionCount"}'
printf '%s' "$data" | jq -e '.result==1' >/dev/null || fail 'getSectionCount'
document_call hop_edit '{"operation":"insertText","params":{"section_idx":0,"para_idx":0,"char_offset":0,"text":"가나"}}'
printf '%s' "$data" | jq -e 'has("result") and .dirty and .canUndo' >/dev/null || fail 'insertText'
check_text '가나'
document_call hop_batch '{"operations":[
  {"operation":"replaceText","params":{"sec":0,"para":0,"char_offset":1,"length":1,"new_text":"다"}},
  {"operation":"insertText","params":{"section_idx":0,"para_idx":0,"char_offset":1,"text":"나"}}
]}'
printf '%s' "$data" | jq -e '(.results | length)==2 and .canUndo' >/dev/null || fail 'batch results'
document_call hop_query '{"operation":"getTextRange","params":{"section_idx":0,"para_idx":0,"char_offset":0,"count":3}}'
printf '%s' "$data" | jq -e '.result=="가나다"' >/dev/null || fail 'getTextRange'
check_text '가나다'
tool hop_undo "$target"
check_text '가나'
tool hop_undo "$target"
check_text ''

# Independent stdio sessions read the bytes on disk, not the editor or its export cache.
root=$(CDPATH='' cd -P "$(dirname "$0")/.." && pwd)
tmpbase=$(CDPATH='' cd -P "${TMPDIR:-/tmp}" && pwd)
umask 077
tmp=$(mktemp -d "$tmpbase/hop-save.XXXXXXXX")
trap 'rm -r "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
case $(uname -s) in MINGW*|MSYS*|CYGWIN*) tmp=$(cygpath -m "$tmp") ;; esac

reopen() {
  [ -s "$file" ] && [ ! -L "$file" ] || fail "$format missing file"
  case "$format:$(od -An -tx1 -N4 "$file" | tr -d '[:space:]')" in
    hwp:d0cf11e0|hwpx:504b0304) ;;
    *) fail "$format unexpected file signature" ;;
  esac
  jq -cn --arg path "$file" '
    {jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-06-18",
      capabilities:{},clientInfo:{name:"hop-reopen",version:"1"}}},
    {jsonrpc:"2.0",method:"notifications/initialized"},
    {jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"hwp_open",arguments:{path:$path}}},
    {jsonrpc:"2.0",id:3,method:"tools/call",params:{name:"hwp_doc_text",arguments:{docId:"doc-1"}}}
  ' > "$tmp/read.in"
  sh "$root/scripts/rhwp-mcp.sh" < "$tmp/read.in" > "$tmp/read.out"
  jq -se --arg text "$expected" '
    any(.[]; .id==2 and .result.structuredContent.docId=="doc-1") and
    any(.[]; .id==3 and (.result.structuredContent.pages | map(.text) | join("") | gsub("[\\r\\n]+$";""))==$text)
  ' "$tmp/read.out" >/dev/null || fail "$format disk readback"
}

check_state() {
  tool hop_get_document "$main"
  printf '%s' "$data" | jq -e --argjson t "$target" --argjson dirty "$1" \
    '.documentId==$t.documentId and .dirty==$dirty' >/dev/null || fail 'wrong document or dirty state'
  check_text "$expected"
}

prefix_text() {
  edit=$(jq -cn --arg text "$1" '{operation:"insertText",params:{section_idx:0,para_idx:0,char_offset:0,text:$text}}')
  document_call hop_edit "$edit"
  expected=$1$expected
  check_state true
}

reject_save() {
  tool "$1" "$2" "$3"
  check_state true
}

check_save() {
  tool "$1" "$2"
  printf '%s' "$data" | jq -e --argjson t "$target" --arg fmt "$format" '
    .documentId==$t.documentId and .dirty==false and .format==$fmt and
    (keys - ["documentId","pageCount","sectionCount","dirty","canUndo","canRedo","format"])==[]
  ' >/dev/null || fail "$1 metadata"
  check_state false
  reopen
}

expected=''
prefix_text '최초'
reject_save hop_save "$target" 'No tracked file. Use hop_save_as.'
printf '%s\n' 'keep this file' > "$tmp/original"
cp "$tmp/original" "$tmp/hop-fixture-existing.hwp"
existing=$(jq -cn --argjson t "$target" --arg path "$tmp/hop-fixture-existing.hwp" '$t+{path:$path}')
reject_save hop_save_as "$existing" 'Save target already exists.'
cmp -s "$tmp/original" "$tmp/hop-fixture-existing.hwp" || fail 'unrelated file overwritten'
for format in hwp hwpx; do
  file="$tmp/hop-fixture 한글.$format"
  save_as=$(jq -cn --argjson t "$target" --arg path "$file" '$t+{path:$path}')
  prefix_text "$format-"
  check_save hop_save_as "$save_as"
  cp "$file" "$tmp/first.$format"
  prefix_text '수정-'
  reject_save hop_save_as "$save_as" 'Save target already exists.'
  cmp -s "$tmp/first.$format" "$file" || fail 'Save As overwrote an existing file'
  check_save hop_save "$target"
  cp "$file" "$tmp/saved.$format"
done
cmp -s "$tmp/saved.hwp" "$tmp/hop-fixture 한글.hwp" || fail 'Save As did not rebind the document'

# Simulate an external writer replacing the tracked HWPX with the older valid copy.
prefix_text '충돌-'
cp "$tmp/first.hwpx" "$file"
reject_save hop_save "$target" 'Source file changed, missing or unsafe.'
cmp -s "$tmp/first.hwpx" "$file" || fail 'external changes overwritten'
printf '%s\n' 'HOP MCP smoke passed: HWP/HWPX save as, save, reopen and no-clobber checks.'
