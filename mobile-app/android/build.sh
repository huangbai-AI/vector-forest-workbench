#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
BUILD="$DIR/build"
ANDROID_JAR="${ANDROID_JAR:-/usr/lib/android-sdk/platforms/android-23/android.jar}"
DX_BIN="${DX_BIN:-$(command -v dalvik-exchange || command -v dx)}"
KEYSTORE="${KEYSTORE:-$DIR/release.keystore}"
KS_PASS="${KS_PASS:-vectorforest2026}"
OUT_APK="${1:-$DIR/workbench-android.apk}"

rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/apk" "$DIR/res/mipmap-xxhdpi" "$DIR/res/mipmap-xxxhdpi"

cp -f "$DIR/../../public/icon-192.png" "$DIR/res/mipmap-xxhdpi/ic_launcher.png"
cp -f "$DIR/../../public/icon-512.png" "$DIR/res/mipmap-xxxhdpi/ic_launcher.png"

# 1. Generate R.java
aapt package -f -m \
  -J "$BUILD/gen" \
  -M "$DIR/AndroidManifest.xml" \
  -S "$DIR/res" \
  -I "$ANDROID_JAR"

# 2. Compile Java -> Java 8 bytecode for Dalvik/ART compatibility
javac -encoding UTF-8 -source 1.8 -target 1.8 \
  -bootclasspath "$ANDROID_JAR" \
  -classpath "$ANDROID_JAR" \
  -d "$BUILD/classes" \
  "$BUILD/gen/com/vectorforest/workbench/R.java" \
  "$DIR/src/com/vectorforest/workbench/MainActivity.java"

# 3. Convert .class -> classes.dex
"$DX_BIN" --dex --output="$BUILD/apk/classes.dex" "$BUILD/classes"

# 4. Package resources + manifest
aapt package -f \
  -M "$DIR/AndroidManifest.xml" \
  -S "$DIR/res" \
  -I "$ANDROID_JAR" \
  -F "$BUILD/unaligned.apk" \
  "$BUILD/apk"

# 5. Zipalign 4-byte boundary
zipalign -f 4 "$BUILD/unaligned.apk" "$BUILD/aligned.apk"

# 6. Sign with V1 + V2 + V3 APK signatures
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -alias vectorforest \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$KS_PASS" -keypass "$KS_PASS" \
    -dname "CN=Vector Forest, OU=Studio, O=Hangzhou Vector Forest Tech, L=Hangzhou, ST=Zhejiang, C=CN" >/dev/null 2>&1
fi

apksigner sign \
  --ks "$KEYSTORE" \
  --ks-key-alias vectorforest \
  --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KS_PASS" \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --v3-signing-enabled true \
  --out "$OUT_APK" \
  "$BUILD/aligned.apk"

apksigner verify --verbose "$OUT_APK"
ls -lh "$OUT_APK"
