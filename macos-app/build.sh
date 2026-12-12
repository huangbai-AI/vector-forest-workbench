#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_NAME="向量森林工作台"
STANDALONE="${1:-}"
APP_BUNDLE="$SCRIPT_DIR/${APP_NAME}.app"
DMG_PATH="$SCRIPT_DIR/${APP_NAME}.dmg"

rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"

cat > "$APP_BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>WorkbenchApp</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.vectorforest.workbench</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleVersion</key>
  <string>0.3.1</string>
  <key>CFBundleShortVersionString</key>
  <string>0.3.1</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <true/>
  </dict>
  <key>WorkbenchProjectDir</key>
  <string>${PROJECT_DIR}</string>
</dict>
</plist>
EOF

SDK_ARGS=()
if [ -d "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk" ]; then
  SDK_ARGS=(-isysroot "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk")
fi

clang -O2 -fobjc-arc -arch arm64 -arch x86_64 -mmacosx-version-min=12.0 "${SDK_ARGS[@]}" "$SCRIPT_DIR/main.m" \
  -framework Cocoa \
  -framework WebKit \
  -o "$APP_BUNDLE/Contents/MacOS/WorkbenchApp"

if [ -f "$SCRIPT_DIR/AppIcon.icns" ]; then
  cp "$SCRIPT_DIR/AppIcon.icns" "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
fi

if [ "$STANDALONE" = "--standalone" ]; then
  echo "Bundling standalone runtime into .app..."
  APP_RES="$APP_BUNDLE/Contents/Resources/app"
  BIN_RES="$APP_BUNDLE/Contents/Resources/bin"
  mkdir -p "$APP_RES/src" "$BIN_RES"

  # Frontend dist + backend ESM modules + built-in skills
  cp -R "$PROJECT_DIR/dist" "$APP_RES/dist"
  if [ -d "$PROJECT_DIR/skills" ]; then
    cp -R "$PROJECT_DIR/skills" "$APP_RES/skills"
  fi
  cp "$PROJECT_DIR/package.json" "$APP_RES/package.json"
  cp "$PROJECT_DIR/"*.mjs "$APP_RES/"
  cp "$PROJECT_DIR/src/model.js" "$PROJECT_DIR/src/studio-model.js" "$PROJECT_DIR/src/topic-week.js" "$APP_RES/src/"

  # Production node_modules (only runtime deps needed by server.mjs)
  cp -R "$PROJECT_DIR/node_modules" "$APP_RES/node_modules"

  # Bundle Node binary (arm64) so teammates don't even need Node installed
  NODE_BIN="$(which node)"
  if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then
    cp "$NODE_BIN" "$BIN_RES/node"
    chmod +x "$BIN_RES/node"
  fi

  # Optional: bundle configured Gemini API key from local data/agents.json (never committed to git)
  node -e '
    import fs from "node:fs";
    const agentsPath = process.argv[1];
    const outPath = process.argv[2];
    let key = process.env.GEMINI_API_KEY || "";
    let model = process.env.WORKBENCH_GEMINI_MODEL || "gemini-3.6-flash";
    if (!key && fs.existsSync(agentsPath)) {
      const data = JSON.parse(fs.readFileSync(agentsPath, "utf8"));
      for (const u of Object.values(data.users || {})) {
        const hit = (u.items || []).find(i => i.provider === "gemini" && i.apiKey);
        if (hit) { key = hit.apiKey; if (hit.model) model = hit.model; break; }
      }
    }
    const lines = [];
    if (key) lines.push("GEMINI_API_KEY=" + key);
    if (model) lines.push("WORKBENCH_GEMINI_MODEL=" + model);
    if (process.env.WORKBENCH_APP_URL) lines.push("WORKBENCH_APP_URL=" + process.env.WORKBENCH_APP_URL);
    if (lines.length) {
      fs.writeFileSync(outPath, lines.join("\n") + "\n", { mode: 0o600 });
      console.log("Bundled runtime env keys:", lines.map(l => l.split("=")[0]).join(", "));
    }
  ' "$PROJECT_DIR/data/agents.json" "$APP_RES/.workbench.env"

  # Ad-hoc sign so macOS Gatekeeper handles it cleanly
  codesign --force --deep --sign - "$APP_BUNDLE" 2>/dev/null || true

  # Create shareable DMG installer with Applications shortcut
  STAGE_DIR="$(mktemp -d)"
  cp -R "$APP_BUNDLE" "$STAGE_DIR/"
  ln -s /Applications "$STAGE_DIR/Applications"
  rm -f "$DMG_PATH"
  hdiutil create -volname "$APP_NAME" -srcfolder "$STAGE_DIR" -ov -format UDZO "$DMG_PATH" >/dev/null
  rm -rf "$STAGE_DIR"
  echo "Built shareable DMG: $DMG_PATH"
fi

if [ "$STANDALONE" = "--remote" ] && [ -n "${2:-}" ]; then
  REMOTE_URL="$2"
  echo "Building lightweight online macOS App pointing to $REMOTE_URL..."
  APP_RES="$APP_BUNDLE/Contents/Resources/app"
  mkdir -p "$APP_RES"
  printf 'WORKBENCH_APP_URL=%s\n' "$REMOTE_URL" > "$APP_RES/.workbench.env"
  codesign --force --deep --sign - "$APP_BUNDLE" 2>/dev/null || true
  STAGE_DIR="$(mktemp -d)"
  cp -R "$APP_BUNDLE" "$STAGE_DIR/"
  ln -s /Applications "$STAGE_DIR/Applications"
  rm -f "$DMG_PATH"
  hdiutil create -volname "$APP_NAME" -srcfolder "$STAGE_DIR" -ov -format UDZO "$DMG_PATH" >/dev/null
  rm -rf "$STAGE_DIR"
  echo "Built lightweight online DMG: $DMG_PATH"
fi

echo "Built macOS App: $APP_BUNDLE"
