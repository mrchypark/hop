#!/bin/sh
# sh scripts/rhwp-mcp.sh [--workspace DIR] [--profile NAME] [--stats]
# Windows: use Git Bash's sh with native Cargo; the cached .exe also accepts
# "mcp-serve --workspace DIR" directly. Relative paths use the caller's cwd.
# RHWP_MCP_NATIVE_SKIA=1 requires PNG support; 0 selects Cargo defaults only.
set -eu

root=$(CDPATH='' cd -P "$(dirname "$0")/.." && pwd)
pin=$(git -C "$root" rev-parse --verify HEAD:third_party/rhwp)
upstream=$root/third_party/rhwp
cache=$root/target/rhwp-mcp/$pin
suffix=
case $(uname -s) in MINGW*|MSYS*|CYGWIN*) suffix=.exe ;; esac
base=$cache/bin/rhwp$suffix
skia=$cache/bin/rhwp-skia$suffix

stage_source() {
    if [ "$(git -C "$upstream" rev-parse --verify HEAD)" != "$pin" ]; then
        echo "Initialize the pinned source: git submodule update --init -- third_party/rhwp"
        exit 1
    fi

    # Cargo resolves all workspace members. mcp-serve embeds manuals at compile
    # time, even when the desktop checkout is sparse and omits these paths.
    set -- Cargo.toml Cargo.lock build.rs src crates vendor data assets template ttfs \
        saved/blank2010.hwp llms.txt LICENSE README.md bindings/Native \
        tools/rhwp-subsecond tools/batch-convert tools/llm_verifier/verdict_protocol \
        tools/llm_verifier/claim_bind tools/llm_verifier/criteria_decomp \
        mydocs/manual/agent_knowledge_map.md mydocs/manual/agent_troubleshooting_guide.md \
        mydocs/manual/recipes mydocs/manual/gym_optional_tool.md \
        mydocs/tech/agent_roadmap/atlas_r1_r200.md

    # Batch only missing objects. Without --worktree-attributes, git archive
    # can prefetch the entire partial clone just to compute export attributes.
    git -C "$upstream" rev-list --no-walk --objects --no-object-names \
        --missing=print "$pin" -- "$@" > "$tmp/objects"
    sed -n 's/^?//p' "$tmp/objects" > "$tmp/missing"
    if [ -s "$tmp/missing" ]; then
        git -C "$upstream" fetch --no-tags --no-write-fetch-head --no-recurse-submodules \
            --filter=blob:none origin --stdin < "$tmp/missing"
    fi
    git -C "$upstream" archive --worktree-attributes --format=tar "$pin" -- "$@" > "$tmp/src.tar"
    mkdir "$tmp/src"
    tar -xf "$tmp/src.tar" -C "$tmp/src"
    mv "$tmp/src" "$cache/src"
}

compile_cli() {
    output=$1
    shift
    cargo build --locked -j 3 -p rhwp --bin rhwp --target-dir "$cache/default" "$@" || return 1
    cp "$cache/default/debug/rhwp$suffix" "$tmp/cli$suffix" || return 1
    mv "$tmp/cli$suffix" "$output"
}

build() (
    mkdir -p "$cache/bin"
    # Both variants share Cargo artifacts, including its final debug/rhwp path.
    tmp=$cache/building
    mkdir "$tmp" || { echo "Check for an in-progress build at $tmp"; exit 1; }
    trap 'rm -r "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    if [ ! -d "$cache/src" ]; then stage_source; fi
    cd "$cache/src"
    export CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
    if [ "$binary" = "$skia" ]; then
        if compile_cli "$skia" --features native-skia; then exit 0; fi
        if [ "$mode" = 1 ]; then exit 1; fi
        echo "native-skia unavailable; building with Cargo defaults (no PNG export)."
    fi
    compile_cli "$base"
)

mode=${RHWP_MCP_NATIVE_SKIA:-auto}
case $mode in
    0) binary=$base ;;
    1) binary=$skia ;;
    auto)
        binary=$skia
        if [ ! -x "$skia" ] && [ -x "$base" ]; then binary=$base; fi ;;
    *) echo "RHWP_MCP_NATIVE_SKIA must be auto, 0 or 1" >&2; exit 2 ;;
esac

# Neither the build nor Git's progress output may consume or contaminate JSON-RPC.
if [ ! -x "$binary" ]; then
    build </dev/null >&2
    if [ "$mode" = auto ] && [ ! -x "$skia" ]; then binary=$base; fi
fi
exec "$binary" mcp-serve "$@"
