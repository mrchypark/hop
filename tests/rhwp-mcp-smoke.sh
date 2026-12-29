#!/bin/sh
# Requires jq. Set RHWP_MCP_NATIVE_SKIA=1 to require a real PNG export.
set -eu
root=$(CDPATH='' cd -P "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/rhwp-mcp.XXXXXXXX")
trap 'rm -r "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$tmp/test workspace"
pin=$(git -C "$root" rev-parse HEAD:third_party/rhwp)
git -C "$root/third_party/rhwp" show "$pin:samples/text-align-2.hwp" > "$tmp/original.hwp"
cp "$tmp/original.hwp" "$tmp/test workspace/input.hwp"

# Each batch is a real, independent stdio session. EOF shuts the child down.
run_batch() {
    (
        cd "$tmp"
        sh "$root/scripts/rhwp-mcp.sh" --workspace 'test workspace' < "$1.in" > "$1.out"
        jq -Rne --slurpfile requests "$1.in" '
            [inputs | fromjson] as $r |
            if ([$r[].id] != [$requests[] | select(has("id")) | .id]) or
               any($r[]; .jsonrpc != "2.0" or has("error") or (has("result") | not))
            then error("invalid stdio response sequence")
            else $r | map({key: .id, value: .result}) | from_entries end
        ' "$1.out" > "$1.json"
    )
}

# Keep all file names relative to a caller outside the repository.
# shellcheck disable=SC2016 # These are jq variables, not shell variables.
rpc='
    def request($id; $method; $params): {jsonrpc:"2.0", id:$id, method:$method, params:$params};
    def call($id; $name; $args): request($id;"tools/call";{name:$name, arguments:$args});
    def initialize:
        request("init";"initialize";{protocolVersion:"2025-06-18",capabilities:{},
            clientInfo:{name:"hop-smoke",version:"1"}}),
        {jsonrpc:"2.0",method:"notifications/initialized"};
'
jq -cn "$rpc"'
    initialize,
    request("tools";"tools/list";{}),
    request("resources";"resources/list";{}),
    request("prompts";"prompts/list";{}),
    request("manifest";"resources/read";{uri:"rhwp://capabilities/mcp"}),
    call("list";"hwp_ws_list";{}),
    call("open";"hwp_ws_open";{id:"w1"}),
    call("text";"hwp_doc_text";{docId:"doc-1"}),
    call("close";"hwp_close";{docId:"doc-1"}),
    call("stale";"hwp_doc_info";{docId:"doc-1"})
' > "$tmp/catalog.in"
run_batch catalog
jq -e '
    (.manifest.contents[0].text | fromjson | .tools) as $cli |
    ["hwp_open","hwp_close","hwp_doc_text","hwp_doc_info","hwp_doc_fields","hwp_doc_tables",
     "hwp_doc_render_page","hwp_doc_search","hwp_doc_structure","hwp_doc_extract_data",
     "hwp_doc_replace_text","hwp_doc_set_cell","hwp_doc_fill_fields","hwp_doc_save",
     "hwp_ws_list","hwp_ws_open","hwp_doc_tree","hwp_ws_journal"] as $session |
    .init.serverInfo.name == "rhwp" and .init.protocolVersion == "2025-06-18" and
    (.tools.tools | length == 184 and (map(.name) | unique | length == 184)) and
    (.tools.tools | map(.name) | sort) == (($cli | map(.name)) + $session | sort) and
    (.resources.resources | map(.uri) | unique | length == 15) and
    (.prompts.prompts | map(.name) | unique | length == 2) and
    .list.structuredContent.count == 1 and .list.structuredContent.entries[0].id == "w1" and
    .open.structuredContent.docId == "doc-1" and .close.structuredContent.closed == true and
    .stale.isError == true
' "$tmp/catalog.json" >/dev/null || { echo 'Catalog or session contract failed' >&2; exit 1; }

jq -ce "$rpc"'
    (.text.structuredContent.pages | map(.text) | join(" ") | match("[[:alnum:]]+").string) as $find |
    initialize,
    (.resources.resources[] | request(.uri;"resources/read";{uri})),
    (.prompts.prompts[] | request(.name;"prompts/get";{name})),
    call("open";"hwp_open";{path:"test workspace/input.hwp"}),
    call("edit";"hwp_doc_replace_text";{docId:"doc-1",find:$find,replace:"HOP_SESSION_TEST"}),
    call("save";"hwp_doc_save";{docId:"doc-1",output:"output.hwp"}),
    call("journal";"hwp_ws_journal";{}),
    call("close";"hwp_close";{docId:"doc-1"}),
    call("reopen";"hwp_open";{path:"output.hwp"}),
    call("after";"hwp_doc_text";{docId:"doc-2"}),
    call("closed";"hwp_close";{docId:"doc-2"}),
    (if (.manifest.contents[0].text | fromjson | any(.tools[]; .name=="hwp_export_png" and .available))
     then call("png";"hwp_export_png";{path:"output.hwp",output:"render"}) else empty end)
' "$tmp/catalog.json" > "$tmp/edit.in"
run_batch edit
jq -e --slurpfile catalog "$tmp/catalog.json" '
    . as $r |
    all($catalog[0].resources.resources[]; .uri as $uri |
        $r[$uri].contents[0] | .uri == $uri and (.text | length > 0)) and
    all($catalog[0].prompts.prompts[]; ($r[.name].messages[0].content.text | length > 0)) and
    all(.[]; .isError != true) and .edit.structuredContent.replacedCount > 0 and
    .journal.structuredContent.entries[0].changed == true and .close.structuredContent.closed and
    .reopen.structuredContent.docId == "doc-2" and .closed.structuredContent.closed and
    any(.after.structuredContent.pages[]; .text | contains("HOP_SESSION_TEST"))
' "$tmp/edit.json" >/dev/null || { echo 'Resource, prompt or edit round trip failed' >&2; exit 1; }
cmp "$tmp/original.hwp" "$tmp/test workspace/input.hwp"
if jq -e 'has("png")' "$tmp/edit.json" >/dev/null; then
    jq -e '.png.structuredContent.renderedCount > 0' "$tmp/edit.json" >/dev/null
    set -- "$tmp/render/"*.png
    [ "$(od -An -tx1 -N8 "$1" | tr -d '[:space:]')" = 89504e470d0a1a0a ]
    echo 'PNG export verified'
else
    [ "${RHWP_MCP_NATIVE_SKIA:-auto}" != 1 ] || exit 1
    echo 'PNG unavailable in default-feature build'
fi
echo 'Verified 184 tool definitions, 15 resources, 2 prompts, workspace and edit/save/reopen'
