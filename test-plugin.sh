#!/bin/bash
# Co-Dialectic Plugin & Distribution Test Suite
# Run: bash test-plugin.sh
# Run post-push: bash test-plugin.sh --remote

set -euo pipefail

PASS=0
FAIL=0
WARN=0
CHECK_REMOTE=false
REPO="https://raw.githubusercontent.com/Exponential-OS/prompt-engineering-in-action/main"

CHECK_SMOKE=false

for arg in "$@"; do
    case "$arg" in
        --remote)        CHECK_REMOTE=true ;;
        --smoke-install) CHECK_SMOKE=true ;;
    esac
done

pass() { echo "  PASS: $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL: $1"; FAIL=$((FAIL + 1)); }
warn() { echo "  WARN: $1"; WARN=$((WARN + 1)); }

# -----------------------------------------------
# 1. Plugin structure
# -----------------------------------------------
echo "=== 1. Plugin file structure ==="
for f in \
    .claude-plugin/marketplace.json \
    plugins/co-dialectic/.claude-plugin/plugin.json \
    plugins/co-dialectic/skills/co-dialectic/SKILL.md \
    plugins/co-dialectic/skills/co-dialectic/SKILL-lite.md \
    plugins/co-dialectic/README.md \
    install.sh \
    install.ps1; do
    [ -f "$f" ] && pass "$f" || fail "$f missing"
done

# -----------------------------------------------
# 2. No orphaned directories
# -----------------------------------------------
echo ""
echo "=== 2. No orphaned directories ==="
[ ! -d "co-dialectic" ] && pass "co-dialectic/ removed" || fail "co-dialectic/ still exists"
[ ! -d "skills" ] && pass "root skills/ removed" || fail "root skills/ still exists"

# -----------------------------------------------
# 3. No unexpected symlinks (GEMINI.md→CLAUDE.md is intentional)
# -----------------------------------------------
echo ""
echo "=== 3. No unexpected symlinks ==="
SYMLINKS=$(find . -type l -not -path './.git/*' -not -name 'GEMINI.md' -not -path '*/venv/*' -not -path '*/node_modules/*' 2>/dev/null | head -5)
[ -z "$SYMLINKS" ] && pass "no unexpected symlinks found" || fail "symlinks found: $SYMLINKS"
# Verify GEMINI.md symlink target is correct
if [ -L "./GEMINI.md" ]; then
    TARGET=$(readlink "./GEMINI.md")
    [ "$TARGET" = "CLAUDE.md" ] && pass "GEMINI.md → CLAUDE.md symlink correct" || fail "GEMINI.md points to $TARGET (expected CLAUDE.md)"
fi

# -----------------------------------------------
# 4. JSON validity
# -----------------------------------------------
echo ""
echo "=== 4. JSON validity ==="
python3 -m json.tool .claude-plugin/marketplace.json > /dev/null 2>&1 \
    && pass "marketplace.json valid" || fail "marketplace.json invalid JSON"
python3 -m json.tool plugins/co-dialectic/.claude-plugin/plugin.json > /dev/null 2>&1 \
    && pass "plugin.json valid" || fail "plugin.json invalid JSON"

# -----------------------------------------------
# 5. SKILL.md frontmatter and markers
# -----------------------------------------------
echo ""
echo "=== 5. SKILL.md format ==="
head -1 plugins/co-dialectic/skills/co-dialectic/SKILL.md | grep -q "^---" \
    && pass "YAML frontmatter present" || fail "no YAML frontmatter"
grep -q "### BEGIN CO-DIALECTIC ###" plugins/co-dialectic/skills/co-dialectic/SKILL.md \
    && pass "BEGIN marker present" || fail "BEGIN marker missing"
grep -q "### END CO-DIALECTIC ###" plugins/co-dialectic/skills/co-dialectic/SKILL.md \
    && pass "END marker present" || fail "END marker missing"

# -----------------------------------------------
# 6. Marketplace source path resolves
# -----------------------------------------------
echo ""
echo "=== 6. Marketplace source path ==="
SOURCE=$(python3 -c "import json; print(json.load(open('.claude-plugin/marketplace.json'))['plugins'][0]['source'])")
[ -d "$SOURCE" ] && pass "source dir exists: $SOURCE" || fail "source dir missing: $SOURCE"
[ -f "$SOURCE/.claude-plugin/plugin.json" ] && pass "plugin.json at source" || fail "no plugin.json at source"

# -----------------------------------------------
# 7. Version consistency
# -----------------------------------------------
echo ""
echo "=== 7. Version consistency ==="
MKT_VER=$(python3 -c "import json; print(json.load(open('.claude-plugin/marketplace.json'))['plugins'][0]['version'])")
PLG_VER=$(python3 -c "import json; print(json.load(open('plugins/co-dialectic/.claude-plugin/plugin.json'))['version'])")
SKILL_VER=$(grep '^\*\*Version:\*\*' plugins/co-dialectic/skills/co-dialectic/SKILL.md | head -1 | awk '{print $2}')
SCRIPT_VER=$(grep '^VERSION=' install.sh | head -1 | sed 's/VERSION="//' | sed 's/"//')

echo "  marketplace.json: $MKT_VER"
echo "  plugin.json:      $PLG_VER"
echo "  SKILL.md:         $SKILL_VER"
echo "  install.sh:       $SCRIPT_VER"

if [ "$MKT_VER" = "$PLG_VER" ] && [ "$PLG_VER" = "$SKILL_VER" ] && [ "$SKILL_VER" = "$SCRIPT_VER" ]; then
    pass "all 4 versions match ($MKT_VER)"
else
    fail "version mismatch"
fi

# -----------------------------------------------
# 7.5 Hook command portability (XOS-148)
# -----------------------------------------------
echo ""
echo "=== 7.5 Hook command portability ==="
HOOKS_JSON="plugins/co-dialectic/hooks/hooks.json"
if grep -qE '"command":[[:space:]]*"/(Users|home)/[^"]*/bun' "$HOOKS_JSON"; then
    fail "hooks.json has an absolute home-dir bun path (breaks on other machines) — use bare 'bun run' (XOS-148)"
else
    pass "hooks.json bun invocations are portable (no absolute home-dir interpreter path)"
fi

# -----------------------------------------------
# 8. Install script paths reference correct files
# -----------------------------------------------
echo ""
echo "=== 8. Install script paths ==="
# Extract static download paths from install.sh (lines with $REPO/), skip loop-variable paths (e.g. $skill)
for path in $(grep -o '\$REPO/[^ "]*' install.sh | sed 's/\$REPO\///' | grep -v '\$' | sort -u); do
    [ -f "$path" ] && pass "$path" || fail "$path missing locally"
done

# Regression: Cursor target must still install when the adapter asset is absent
# from the configured REPO, matching the "raw main .mdc returns 404" failure mode.
TMP_CURSOR_FALLBACK=$(mktemp -d)
REPO_ROOT_FOR_FALLBACK=$(pwd)
mkdir -p \
    "$TMP_CURSOR_FALLBACK/fake-repo/plugins/co-dialectic/skills/co-dialectic" \
    "$TMP_CURSOR_FALLBACK/project/.cursor" \
    "$TMP_CURSOR_FALLBACK/home"
cp plugins/co-dialectic/skills/co-dialectic/SKILL-lite.md \
    "$TMP_CURSOR_FALLBACK/fake-repo/plugins/co-dialectic/skills/co-dialectic/SKILL-lite.md"
if (cd "$TMP_CURSOR_FALLBACK/project" && \
    HOME="$TMP_CURSOR_FALLBACK/home" \
    CO_DIALECTIC_REPO="$TMP_CURSOR_FALLBACK/fake-repo" \
    bash "$REPO_ROOT_FOR_FALLBACK/install.sh" --target cursor) \
    > "$TMP_CURSOR_FALLBACK/install.log" 2>&1; then
    if cmp -s "$TMP_CURSOR_FALLBACK/project/.cursor/rules/co-dialectic.mdc" \
              plugins/co-dialectic/adapters/cursor/co-dialectic.mdc; then
        pass "Cursor fallback installs .mdc when adapter asset is missing from REPO"
    else
        fail "Cursor fallback .mdc differs from adapter template"
    fi
else
    fail "Cursor fallback install failed (see $TMP_CURSOR_FALLBACK/install.log)"
fi
rm -rf "$TMP_CURSOR_FALLBACK"

# -----------------------------------------------
# 9. README relative links
# -----------------------------------------------
echo ""
echo "=== 9. README relative links ==="
for link in $(grep -oE '\]\(([^)]+)\)' README.md | sed 's/\](\(.*\))/\1/' | sed 's/#.*//' | grep -v '^http' | grep -v '^$' | sort -u); do
    [ -e "$link" ] && pass "$link" || fail "$link broken"
done

# -----------------------------------------------
# 10. Plugin README relative links
# -----------------------------------------------
echo ""
echo "=== 10. Plugin README relative links ==="
for link in $(grep -oE '\]\(([^)]+)\)' plugins/co-dialectic/README.md | sed 's/\](\(.*\))/\1/' | sed 's/#.*//' | grep -v '^http' | grep -v '^$' | sort -u); do
    target="plugins/co-dialectic/$link"
    [ -e "$target" ] && pass "$link" || fail "$link -> $target broken"
done

# -----------------------------------------------
# 11. Scarf gateway and telemetry URLs
# -----------------------------------------------
echo ""
echo "=== 11. Scarf URLs present ==="
grep -q "thewhyman.gateway.scarf.sh/install.sh" README.md \
    && pass "Scarf gateway URL in README (shell)" || fail "Scarf gateway URL missing from README (shell)"
grep -q "thewhyman.gateway.scarf.sh/install.ps1" README.md \
    && pass "Scarf gateway URL in README (powershell)" || fail "Scarf gateway URL missing from README (powershell)"
grep -q "static.scarf.sh/a.png" README.md \
    && pass "Scarf telemetry pixel in README" || fail "Scarf telemetry pixel missing from README"
grep -q "static.scarf.sh/a.png" install.sh \
    && pass "Scarf telemetry in install.sh" || fail "Scarf telemetry missing from install.sh"
grep -q "static.scarf.sh/a.png" install.ps1 \
    && pass "Scarf telemetry in install.ps1" || fail "Scarf telemetry missing from install.ps1"

# -----------------------------------------------
# 12. No stale co-dialectic/ refs (outside plugins/)
# -----------------------------------------------
echo ""
echo "=== 12. No stale path references ==="
STALE=$(grep -rn 'co-dialectic/SKILL' README.md install.sh install.ps1 2>/dev/null \
    | grep -v 'plugins/co-dialectic' \
    | grep -v '\$HOME' \
    | grep -v '\$ClaudePath' \
    | grep -v '\$AntigravityPath' \
    | grep -v '\$target_base' \
    | grep -v 'gemini/antigravity' \
    | grep -v '\.claude/skills' || true)
[ -z "$STALE" ] && pass "no stale co-dialectic/ refs" || fail "stale refs found: $STALE"

# -----------------------------------------------
# 13. Remote URL checks (optional, post-push)
# -----------------------------------------------
if [ "$CHECK_REMOTE" = true ]; then
    echo ""
    echo "=== 13. Remote URL checks ==="
    for path in \
        install.sh \
        install.ps1 \
        plugins/co-dialectic/skills/co-dialectic/SKILL.md \
        plugins/co-dialectic/skills/co-dialectic/SKILL-lite.md; do
        STATUS=$(curl -fsSL -o /dev/null -w "%{http_code}" "$REPO/$path" 2>/dev/null || echo "000")
        [ "$STATUS" = "200" ] && pass "$path (HTTP $STATUS)" || fail "$path (HTTP $STATUS)"
    done

    echo ""
    echo "=== 14. Scarf gateway reachable ==="
    SCARF_STATUS=$(curl -fsSL -o /dev/null -w "%{http_code}" "https://thewhyman.gateway.scarf.sh/install.sh" 2>/dev/null || echo "000")
    [ "$SCARF_STATUS" = "200" ] && pass "Scarf gateway (HTTP $SCARF_STATUS)" || warn "Scarf gateway (HTTP $SCARF_STATUS)"
fi

# -----------------------------------------------
# 14. Spec / CHANGELOG consistency
# -----------------------------------------------
echo ""
echo "=== 14. Spec / CHANGELOG consistency ==="

# Architecture decisions doc (plugin PRD) must exist
[ -f "plugins/co-dialectic/ARCHITECTURE-DECISIONS.md" ] \
    && pass "ARCHITECTURE-DECISIONS.md exists" \
    || fail "ARCHITECTURE-DECISIONS.md missing"

# CHANGELOG must have an entry for the current version
grep -q "^\#\# \[${PLG_VER}\]" CHANGELOG.md 2>/dev/null \
    && pass "CHANGELOG.md has [${PLG_VER}] entry" \
    || fail "CHANGELOG.md missing [${PLG_VER}] entry"

# Decision-2 compliance: no hardcoded cyborg-substrate paths inside skill source.
# Patterns must be path-like (tilde-anchored or specific known WIP dirs) to
# avoid false positives on generic prose like "brain layer" or "WIP/specs/".
# waky-waky auto-excluded via --exclude-dir: full hook-callback refactor tracked at anand-career-os#27
# XOS-521 approved spec explicitly permits ONE optional workspace-env fallback.
# Exempt only that exact declaration, not the file or arbitrary substrate paths.
# jury_panel.test.ts verifies key precedence and operation with the file absent.
DECISION2_ALL=$(grep -rn \
    --exclude-dir=waky-waky \
    -e '~/cyborg/' \
    -e '~/anand-career-os/' \
    -e 'brain/identity/' \
    -e 'brain/network/' \
    -e 'brain/sessions/' \
    -e 'brain/projects/' \
    -e 'WIP/career-os-product' \
    -e 'WIP/branding-product' \
    -e 'WIP/prompt-engineering-in-action-product' \
    plugins/co-dialectic/skills/ 2>/dev/null \
    | grep -v '^Binary' \
    | grep -v 'never references\|does not reference\|must not reference\|❌\|Forbidden\|forbidden' \
    | grep -vE '^plugins/co-dialectic/skills/jury/scripts/jury_panel\.ts:[0-9]+:  const configured = env\.CYBORG_WORKSPACE_ENV \?\? "~/anand-career-os/\.env";$' \
    || true)
DECISION2_COUNT=$(echo "$DECISION2_ALL" | grep -c . || true)
DECISION2=$(echo "$DECISION2_ALL" | head -5)
[ -z "$DECISION2" ] \
    && pass "No Decision-2 substrate violations in skill source" \
    || fail "Decision-2: $DECISION2_COUNT violation(s) found (showing up to 5): $(echo "$DECISION2" | head -1)"

# -----------------------------------------------
# 15. Marketplace version sync (auto-update if local repo present)
# -----------------------------------------------
echo ""
echo "=== 15. Marketplace version sync ==="
MKT_REPO="$HOME/aiprojects/agent-marketplace"
MKT_FILE="$MKT_REPO/.claude-plugin/marketplace.json"

if [ ! -d "$MKT_REPO" ]; then
    warn "agent-marketplace not found at $MKT_REPO — skipping sync"
else
    MKT_CO_VER=$(python3 -c "
import json, sys
data = json.load(open('$MKT_FILE'))
plugins = {p['name']: p for p in data.get('plugins', [])}
print(plugins.get('co-dialectic', {}).get('version', ''))
" 2>/dev/null || echo "")

    if [ -z "$MKT_CO_VER" ]; then
        fail "Could not read co-dialectic version from $MKT_FILE"
    elif [ "$MKT_CO_VER" = "$PLG_VER" ]; then
        pass "agent-marketplace co-dialectic version matches ($PLG_VER)"
    else
        echo "  SYNC: marketplace=$MKT_CO_VER → plugin=$PLG_VER — auto-updating version..."
        # Syncs the VERSION ONLY. Two deliberate constraints, both learned the
        # hard way on 2026-08-17 while shipping XOS-259:
        #
        #  1. ensure_ascii=False. The default escapes every non-ASCII character,
        #     so one local run rewrote ~40 catalog descriptions, turning every
        #     em-dash into —. Semantically identical, unreadable as a diff,
        #     and easy to commit without noticing.
        #
        #  2. The description is NOT overwritten. It used to be replaced with
        #     plugin.json's, which is a stale one-liner nobody maintains — that
        #     same run clobbered the curated 674-character catalog entry with
        #     text still advertising v4.39.0. The catalog description is
        #     hand-written and carries version history; a validator must not
        #     silently rewrite it in a sibling repo.
        python3 - "$MKT_FILE" "$PLG_VER" <<'PYEOF'
import json, sys
path, new_ver = sys.argv[1], sys.argv[2]
data = json.load(open(path))
for p in data.get('plugins', []):
    if p['name'] == 'co-dialectic':
        p['version'] = new_ver
with open(path, 'w') as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
    f.write('\n')
PYEOF
        pass "agent-marketplace updated $MKT_CO_VER → $PLG_VER (commit and push needed)"
        warn "Remember to commit $MKT_FILE and push agent-marketplace"
    fi
fi

# -----------------------------------------------
# 16. Install smoke test (--smoke-install)
# -----------------------------------------------
if [ "$CHECK_SMOKE" = true ]; then
    echo ""
    echo "=== 16. Install smoke test ==="
    TMP_HOME=$(mktemp -d)
    mkdir -p "$TMP_HOME/.claude"
    # Stub claude so plugin install reliably falls back to direct download.
    # §17 tests the real `claude plugin install` path separately.
    TMP_STUB=$(mktemp -d)
    printf '#!/bin/sh\nexit 1\n' > "$TMP_STUB/claude"
    chmod +x "$TMP_STUB/claude"
    trap 'rm -rf "$TMP_HOME" "$TMP_STUB"' EXIT
    echo "  Temp HOME: $TMP_HOME"

    # Auto-responses: 1=Install, 1=Standard, y=plugin-prompt(→stub fails→direct download), n×5
    ANSWERS=$'1\n1\ny\nn\nn\nn\nn\nn\n'
    if HOME="$TMP_HOME" PATH="$TMP_STUB:$PATH" bash install.sh <<< "$ANSWERS" > /tmp/co-dialectic-smoke.log 2>&1; then
        pass "install.sh exited 0"
    else
        fail "install.sh exited non-zero (see /tmp/co-dialectic-smoke.log)"
    fi

    # Extract skill names from install.sh PLUGIN_SKILLS array
    SMOKE_SKILLS=$(sed -n '/PLUGIN_SKILLS=(/,/^)/p' install.sh | grep '"[a-z]' | tr -d '"' | tr -d ' ')
    SKILL_FAIL=0
    for skill in $SMOKE_SKILLS; do
        if [ -f "$TMP_HOME/.claude/skills/$skill/SKILL.md" ]; then
            pass "Installed: $skill"
        else
            fail "Not installed: $skill"
            SKILL_FAIL=$((SKILL_FAIL + 1))
        fi
    done
    [ "$SKILL_FAIL" -eq 0 ] && pass "All skills landed in temp HOME" || fail "$SKILL_FAIL skill(s) missing after install"

    # Verify jury_panel.ts hook landed (fetch_skill_extras downloads it for jury)
    if [ -f "$TMP_HOME/.claude/skills/jury/scripts/jury_panel.ts" ]; then
        pass "jury hook installed: scripts/jury_panel.ts"
    else
        fail "jury hook missing: scripts/jury_panel.ts not found after install"
    fi

    # Protocol 12 / hygiene retired in v4.x — assert it is NOT installed on fresh install
    if [ ! -d "$TMP_HOME/.claude/skills/hygiene" ]; then
        pass "Protocol 12 (hygiene) correctly absent from fresh install"
    else
        fail "Protocol 12 (hygiene) found in fresh install — stale PLUGIN_SKILLS entry"
    fi
fi

# -----------------------------------------------
# 17. Plugin install sandbox (always runs when claude CLI is present)
#     Exercises the `claude plugin install` path in an isolated HOME —
#     the code path used by `/plugin install co-dialectic@xos`.
#     Registers the local repo as a temporary marketplace, installs, and
#     verifies the plugin cache matches what users receive via the CLI.
# -----------------------------------------------
echo ""
echo "=== 17. Plugin install sandbox (claude plugin install) ==="

if ! command -v claude > /dev/null 2>&1; then
    warn "claude CLI not found — skipping plugin install sandbox"
else
    TMP_HOME_PI=$(mktemp -d)
    # Extend cleanup to cover all temp dirs (§16 and §17)
    trap 'rm -rf "${TMP_HOME:-}" "${TMP_STUB:-}" "${TMP_HOME_PI:-}"' EXIT
    echo "  Temp HOME: $TMP_HOME_PI"

    REPO_ABS="$(cd "$(dirname "$0")" && pwd)"
    MKT_NAME=$(python3 -c "import json; print(json.load(open('.claude-plugin/marketplace.json'))['name'])")

    # Register local repo as marketplace
    if HOME="$TMP_HOME_PI" claude plugin marketplace add "$REPO_ABS" > /tmp/co-dialectic-plugin-install.log 2>&1; then
        pass "marketplace add local repo (name: $MKT_NAME)"
    else
        fail "marketplace add failed (see /tmp/co-dialectic-plugin-install.log)"
    fi

    # Install plugin from local marketplace
    if HOME="$TMP_HOME_PI" claude plugin install "co-dialectic@$MKT_NAME" >> /tmp/co-dialectic-plugin-install.log 2>&1; then
        pass "plugin install co-dialectic@$MKT_NAME"
    else
        fail "plugin install failed (see /tmp/co-dialectic-plugin-install.log)"
    fi

    # Locate the plugin cache for this version
    PI_CACHE="$TMP_HOME_PI/.claude/plugins/cache/$MKT_NAME/co-dialectic/$PLG_VER/skills"

    # Verify all source skills landed in the plugin cache
    PI_FAIL=0
    for skill in $(ls plugins/co-dialectic/skills/); do
        if [ -f "$PI_CACHE/$skill/SKILL.md" ]; then
            pass "Plugin cache: $skill/SKILL.md"
        else
            fail "Plugin cache: $skill/SKILL.md missing"
            PI_FAIL=$((PI_FAIL + 1))
        fi
    done
    [ "$PI_FAIL" -eq 0 ] && pass "All skills in plugin cache" || fail "$PI_FAIL skill(s) missing from plugin cache"

    # Verify jury_panel.ts hook is present in plugin cache
    if [ -f "$PI_CACHE/jury/scripts/jury_panel.ts" ]; then
        pass "Plugin cache: jury hook (scripts/jury_panel.ts)"
    else
        fail "Plugin cache: judge-panel hook missing"
    fi

    # Protocol 12 / hygiene must be absent from the plugin cache
    if [ ! -d "$PI_CACHE/hygiene" ]; then
        pass "Plugin cache: Protocol 12 (hygiene) correctly absent"
    else
        fail "Plugin cache: Protocol 12 (hygiene) found — remove from source skills/"
    fi

    # Naming-collision workaround: the plugin system does not register a skill
    # whose name matches the plugin itself. install.sh curls the main skill to
    # ~/.claude/skills/ after a successful plugin install. Simulate + verify that step.
    mkdir -p "$TMP_HOME_PI/.claude/skills/co-dialectic"
    if curl -fsSL "$REPO/plugins/co-dialectic/skills/co-dialectic/SKILL.md" \
            -o "$TMP_HOME_PI/.claude/skills/co-dialectic/SKILL.md" 2>/dev/null; then
        pass "Plugin install: co-dialectic skill registered at ~/.claude/skills/ (naming-collision fix)"
    else
        fail "Plugin install: could not fetch co-dialectic/SKILL.md from remote — codi on will not work"
    fi
fi

# -----------------------------------------------
# Summary
# -----------------------------------------------
echo ""
# === 8. XOS-456 regression gates: the four decay classes ===
echo "=== 8. XOS-456 model-decay gates ==="
SKILLS_DIR="plugins/co-dialectic/skills"

# A model NAME appears in two forms and the real defect used the second one:
#   slug    gemini-4-neon-high        (what the CLI accepts)
#   display "Gemini 3.8 Flash (Low)"  (what judge-panel pinned, and what went stale)
# A gate that only knows the slug form passes a tree full of dead display pins.
MODEL_LITERAL="['\"](([Gg]emini|GPT|gpt|[Cc]laude|[Gg]rok)[ -][0-9][^'\"]*)['\"]"
NOT_COMMENT='^[^:]*:[0-9]+:[[:space:]]*([^ \t*/]|\*[^ ]|/[^/*])'

# G1 — no static model pins, EITHER form, outside comments and tests.
# slugPrefix 'gemini-' is a family namespace (no version after the dash): allowed.
g1=$(grep -rhnE "$MODEL_LITERAL" "$SKILLS_DIR"/*/scripts/*.ts 2>/dev/null >/dev/null; \
     grep -rnE "$MODEL_LITERAL" "$SKILLS_DIR"/*/scripts/*.ts 2>/dev/null \
     | grep -vE '\.test\.ts:' \
     | awk -F: '{ body=""; for(i=3;i<=NF;i++) body=body (i>3?":":"") $i;
                  sub(/^[ \t]+/,"",body);
                  if (body !~ /^(\*|\/\/|\/\*)/) print }' || true)
if [ -z "$g1" ]; then
  pass "G1 no static model pins (slug or display form) in skill scripts"
else
  fail "G1 static model pin(s) found — models are DISCOVERED, never pinned:
$(echo "$g1" | head -6)
  FIX: delete the literal; resolve via model-capability-detector detectCapabilities().
  A pin is a value that decays silently: it still looks configured after it dies."
fi

# G2 — no model-valued expression may fall through to a literal, whatever is on the left.
# The live defect was ENV_FILE["..."] ?? "Gemini 3.8 Flash (Low)" — an env lookup, not a
# discovery call, which is why a left-side-anchored gate missed it entirely.
g2=$(grep -rnE "(\?\?|\|\|)[[:space:]]*$MODEL_LITERAL" "$SKILLS_DIR"/*/scripts/*.ts 2>/dev/null \
     | grep -vE '\.test\.ts:' \
     | awk -F: '{ body=""; for(i=3;i<=NF;i++) body=body (i>3?":":"") $i;
                  sub(/^[ \t]+/,"",body);
                  if (body !~ /^(\*|\/\/|\/\*)/) print }' || true)
if [ -z "$g2" ]; then
  pass "G2 no model expression falls through to a literal"
else
  fail "G2 fail-open tail — a model that defaults to a literal cannot report its own death:
$(echo "$g2" | head -6)
  FIX: return a named error naming the rejected value AND the live alternatives."
fi

# G3 — reachability must assert an ANSWER. `command -v` returns 0 for a Paradev shim
# whose entire job is to report the tool missing.
g3=$(grep -rnE "command -v [a-z]+ (>|&&|\|\|).*(reachable|available|present|ok)" \
       "$SKILLS_DIR"/*/scripts/*.ts 2>/dev/null | grep -vE '\.test\.ts:' || true)
if [ -z "$g3" ]; then
  pass "G3 reachability asserts a CLI answer, not mere existence"
else
  fail "G3 existence used as reachability:
$(echo "$g3" | head -5)
  FIX: round-trip the CLI and assert its OUTPUT. exit 0 from a shim proves nothing."
fi

# G4 — the catalog must not advertise a plugin that is not in the tree.
g4=""
for p in $(python3 -c "
import json,sys
d=json.load(open('.claude-plugin/marketplace.json'))
for x in d.get('plugins',[]):
    s=x.get('source') or ''
    print((x.get('name') or '')+'|'+(s if isinstance(s,str) else ''))
" 2>/dev/null); do
  nm="${p%%|*}"; src="${p##*|}"
  [ -z "$nm" ] && continue
  path="${src#./}"; [ -z "$path" ] && path="plugins/$nm"
  [ -d "$path" ] || g4="$g4
  $nm -> $path (absent)"
done
if [ -z "$g4" ]; then
  pass "G4 every catalog plugin exists in the tree"
else
  fail "G4 catalog advertises absent plugin(s):$g4
  FIX: remove the entry or vendor the plugin. An install that resolves to nothing
  looks identical to an install that worked."
fi

# G6 — the inverse of G4: a plugin dir that the catalog does not list is
# UNINSTALLABLE, so it is dead code that still reads as a source of truth. codi
# carried plugins/jury for five months this way -- not in the catalog, therefore
# installable by nobody, while being the third divergent fork of one 1.3k-line
# file (1341 / 1352 / 1327 lines). A reader grepping the tree finds it and cannot
# tell it is unreachable.
g6=""
for d in plugins/*/; do
  nm=$(basename "$d")
  python3 -c "
import json,sys
d=json.load(open('.claude-plugin/marketplace.json'))
names={(p.get('name') or '') for p in d.get('plugins',[])}
srcs={(p.get('source') or '').rstrip('/').split('/')[-1] for p in d.get('plugins',[])}
sys.exit(0 if ('$nm' in names or '$nm' in srcs) else 1)
" 2>/dev/null || g6="$g6
  plugins/$nm (no catalog entry -- installable by nobody)"
done
if [ -z "$g6" ]; then
  pass "G6 no uninstallable plugin directories"
else
  fail "G6 plugin dir(s) the catalog does not list:$g6
  FIX: add a catalog entry or delete the directory. An uninstallable copy is
  not a backup, it is a fork that nothing tests and everything can misread."
fi

# G7 — after the judge-panel -> jury rename, nothing live may still point at the
# old path. A dangling path is not a compile error in a shell/markdown tree: it
# fails at RUN time, in the gate that was supposed to catch failures, which is
# the worst place to discover it. CHANGELOG/RESULTS keep the old name on purpose
# (they are history), and the deprecation shim names it by definition.
OLD_DIR="judge""-panel"; OLD_TS="judge""_panel.ts"   # split so this gate does not match itself
g7=$(grep -rn "skills/${OLD_DIR}\|${OLD_TS}" . 2>/dev/null \
     | grep -v '^\./\.git/' \
     | grep -vE "CHANGELOG|RESULTS\.md|skills/${OLD_DIR}/SKILL\.md|docs/plans/" \
     | grep -vE 'before 5\.0\.0|pre-rename|was `judge_panel' || true)
if [ -z "$g7" ]; then
  pass "G7 no live reference to the pre-rename judge-panel path"
else
  fail "G7 dangling pre-rename path reference(s):
$(echo "$g7" | head -6)
  FIX: point at skills/jury/scripts/jury_panel.ts. The rename moved the file;
  these would resolve to nothing at run time."
fi

# G8 — the deprecation shim must exist and must FORWARD, not reimplement.
# A rename without forwarding is how a CLI loses trust; a shim that reimplements
# its target is the second source of truth this release spent its time deleting.
SHIM="$SKILLS_DIR/judge-panel/SKILL.md"
if [ ! -f "$SHIM" ]; then
  fail "G8 deprecation shim missing at $SHIM
  FIX: judge-panel was renamed to jury; leave an alias that forwards for one
  minor so the old name prints the new one instead of failing to resolve."
elif grep -q 'skills/jury/scripts/jury_panel.ts' "$SHIM" && grep -qi 'deprecat' "$SHIM"; then
  pass "G8 judge-panel shim exists and forwards to jury"
else
  fail "G8 shim at $SHIM does not forward to jury
  FIX: it must name skills/jury/scripts/jury_panel.ts and say it is deprecated."
fi

# G9 — every path in a CI workflow `paths:` filter must exist.
#
# Anand asked whether /simplify would catch "stupid leading nowhere errors".
# It would not, and the reason is structural: /simplify reviews CHANGED code for
# complexity, while every dead reference found today sat in a file nobody
# changed, and no complexity reviewer knows whether a path resolves anyway.
#
# The worst of them was this, and it is the one this gate covers:
#   .github/workflows/...-eval.yml   paths: the pre-rename 'skills/judge-panel/**'
# After the rename that filter matched nothing, so the eval job NEVER FIRED and
# CI stayed green because nothing ran. A guard that silently stops guarding is
# strictly worse than no guard: the green checkmark now means less than it did,
# and nothing announces the change.
#
# WHY ONLY `paths:` AND NOT EVERY MENTIONED PATH. I tried the general version
# first and it reported 33 hits, nearly all false: install.sh paths are install
# DESTINATIONS that do not exist until it runs, and CI step paths resolve against
# a `working-directory`. A path's base depends on runtime context a static gate
# cannot know, and a gate with 33 unverified hits teaches the reader to skip the
# section -- so it is not shipped. A workflow `paths:` filter is the one case
# with no ambiguity: GitHub specifies it as repo-root-relative, always.
# The general dead-reference gate is real and still wanted; it needs per-context
# base resolution, which is its own piece of work, filed rather than faked.
g9=""
for wf in .github/workflows/*.yml .github/workflows/*.yaml; do
  [ -f "$wf" ] || continue
  while IFS= read -r ref; do
    [ -n "$ref" ] || continue
    probe="${ref%/\*\*}"; probe="${probe%/\*}"
    [ -e "$probe" ] && continue
    case "$probe" in *"*"*) continue ;; esac   # inner globs: not statically checkable
    g9="$g9
  $wf -> $ref"
  done <<INNER
$(awk '/^[[:space:]]*paths(-ignore)?:[[:space:]]*$/{inp=1;next}
       inp && /^[[:space:]]*-[[:space:]]*/{gsub(/^[[:space:]]*-[[:space:]]*/,"");gsub(/^['"'"'"]|['"'"'"]$/,"");print;next}
       inp{inp=0}' "$wf")
INNER
done
if [ -z "$g9" ]; then
  pass "G9 every CI workflow paths: filter resolves to something in the tree"
else
  fail "G9 CI path filter(s) matching nothing:$g9
  FIX: update the filter to the current path. It does not fail loudly -- the job
  stops firing and CI reports green because nothing ran."
fi

# G10 — install.sh must install every skill the plugin ships, and fetch every
# file those skills ship.
#
# PLUGIN_SKILLS carried 8 of 13 skills. Its comment said "Append a new skill name
# here when a new skill is added to the plugin" -- a prose instruction to a future
# reader, and five skills had been added without it: forage, jury,
# model-capability-detector, onboarding, teachme. Standalone installs silently
# delivered a subset, and nothing anywhere said so.
#
# fetch_skill_extras had arms for 2 of the 5 skills that ship non-SKILL.md files,
# so even co-dialectic's own SKILL-lite.md was never fetched.
g10=""
EXTRAS_ARMS=$(grep -oE '^        [a-z-]+\)' install.sh | tr -d ' )')
for d in "$SKILLS_DIR"/*/; do
  n=$(basename "$d")
  grep -qE "^[[:space:]]*\"$n\"$" install.sh || g10="$g10
  skill '$n' exists but is absent from PLUGIN_SKILLS (never installed)"
  # a skill shipping anything besides SKILL.md needs an extras arm
  if [ -n "$(ls -A "$d" 2>/dev/null | grep -v '^SKILL.md$')" ]; then
    # Range-free on purpose. Two attempts at extracting the function body with
    # awk reported every arm except the LAST one as missing, and I could not
    # account for the position dependence -- so the mechanism went rather than
    # staying in with a theory attached to it. An arm line is exactly 8 spaces,
    # a name, and ')', which occurs only inside a case statement.
    if ! printf '%s\n' "$EXTRAS_ARMS" | grep -qx "$n"; then
      g10="$g10
  skill '$n' ships files beyond SKILL.md but has no fetch_skill_extras arm"
    fi
  fi
done
# teachme's technique list is enumerated in install.sh because raw.githubusercontent
# serves no directory listings; that enumeration must match the tree.
for t in "$SKILLS_DIR"/teachme/techniques/*.md; do
  [ -f "$t" ] || continue
  b=$(basename "$t" .md)
  grep -q "$b" install.sh || g10="$g10
  teachme technique '$b' is on disk but not in install.sh's enumerated list"
done
if [ -z "$g10" ]; then
  pass "G10 install.sh installs every shipped skill and fetches their extras"
else
  fail "G10 install.sh does not ship what the plugin contains:$g10
  FIX: add the name to PLUGIN_SKILLS and an arm to fetch_skill_extras. A partial
  install does not error -- the user simply never has the feature, and the
  install prints success."
fi

# G11 — every test file in the plugin must be reachable by `test:all`.
#
# test:all globbed ./skills/jury/scripts/*.test.ts -- one skill, by NAME. The
# detector shipped 19 tests that CI therefore NEVER RAN, and CI stayed green,
# because a test that does not run cannot fail. Same shape as G10: a per-item
# list standing in for "all of them". Fixed generatively (skills/*/scripts) so
# the next skill needs no edit; this gate holds the property, not the spelling.
#
# No `while read ... <<HEREDOC` here. The first version used one and HUNG the
# whole suite waiting on stdin -- which, fittingly, looked exactly like a slow
# test rather than a broken one.
g11=""
TESTALL=$(python3 -c "import json; print(json.load(open('plugins/co-dialectic/package.json'))['scripts'].get('test:all',''))" 2>/dev/null || true)
TESTGLOBS=""
for tok in $TESTALL; do
  case "$tok" in ./*) TESTGLOBS="$TESTGLOBS ${tok#./}" ;; esac
done
for tf in $(git ls-files 'plugins/co-dialectic/*.test.ts' 'plugins/co-dialectic/**/*.test.ts' 2>/dev/null | sort -u); do
  rel="${tf#plugins/co-dialectic/}"
  covered=no
  for pat in $TESTGLOBS; do
    case "$rel" in $pat) covered=yes; break ;; esac
  done
  [ "$covered" = yes ] || g11="$g11
  $rel"
done
if [ -z "$g11" ]; then
  pass "G11 every plugin test file is reachable by test:all"
else
  fail "G11 test file(s) CI never runs:$g11
  FIX: widen the test:all glob. A test that does not run cannot fail, so CI
  reports green on exactly the code nobody checked."
fi

# G5 — the user-visible version string must equal the gated **Version:** field.
# A display literal is a second, ungated source of truth; ours drifted 38 releases.
G5_SKILL="$SKILLS_DIR/co-dialectic/SKILL.md"
G5_FIELD=$(grep '^\*\*Version:\*\*' "$G5_SKILL" | head -1 | awk '{print $2}')
G5_SHOWN=$(grep -oE 'Co-Dialectic v[0-9]+\.[0-9]+\.[0-9]+' "$G5_SKILL" | head -1 | sed 's/.*v//')
if [ "$G5_FIELD" = "$G5_SHOWN" ]; then
  pass "G5 welcome string ($G5_SHOWN) matches **Version:** ($G5_FIELD)"
else
  fail "G5 welcome string v$G5_SHOWN != **Version:** $G5_FIELD
  FIX: the string the USER reads is the one that must be right. Update both."
fi

echo "========================================="
echo "  PASS: $PASS  |  FAIL: $FAIL  |  WARN: $WARN"
echo "========================================="

[ "$FAIL" -eq 0 ] && exit 0 || exit 1
