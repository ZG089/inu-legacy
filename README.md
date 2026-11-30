# inu-legacy

[![Latest Release](https://img.shields.io/github/v/release/ZG089/inu-legacy?label=release&color=blue)](https://github.com/ZG089/inu-legacy/releases)
[![Build Status](https://img.shields.io/github/actions/workflow/status/ZG089/inu-legacy/legacy.yml?branch=main&label=build)](https://github.com/ZG089/inu-legacy/actions/workflows/legacy.yml)
[![Target ABI](https://img.shields.io/badge/ABI-armeabi--v7a%20%7C%20arm64--v8a-orange)](#downloads)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

A 32-bit ARM (`armeabi-v7a`) and 64-bit ARM (`arm64-v8a`) fork of [teidesu/inugram](https://github.com/teidesu/inugram)

Upstream Inugram does not provide 32-bit ARM support, targeting `arm64-v8a` exclusively. `inu-legacy` adds full 32-bit compatibility for older hardware and legacy devices while still building `arm64-v8a` variants and maintaining automated synchronization with upstream releases.

---

## Downloads

Releases are published automatically on every upstream release tag:

| Variant | Artifact | Description |
| :--- | :--- | :--- |
| **Full (32-bit)** | `inugram-legacy-<version>-<sha>-<run>-armeabi-v7a.apk` | `armeabi-v7a` build with QuickJS plugin engine and LSPlant ART method hooking. |
| **Pluginless (32-bit)** | `inugram-legacy-<version>-<sha>-<run>-pluginless-armeabi-v7a.apk` | Lightweight `armeabi-v7a` build without native plugin/hooking runtimes. |
| **Full (64-bit)** | `inugram-legacy-<version>-<sha>-<run>-arm64-v8a.apk` | `arm64-v8a` build with QuickJS plugin engine and LSPlant ART method hooking. |
| **Pluginless (64-bit)** | `inugram-legacy-<version>-<sha>-<run>-pluginless-arm64-v8a.apk` | Lightweight `arm64-v8a` build without native plugin/hooking runtimes. |

Download signed APKs from [GitHub Releases](https://github.com/ZG089/inu-legacy/releases).

---

## Features

### 32-Bit ARM Port
* **Full `armeabi-v7a` support:** Runs on 32-bit ARM Android devices (API level 23+).
* **Dual variants:** Available in both **Full** (plugin engine + ART hooking) and **Pluginless** variants.
* **Class-aware ELF parsing:** Native 32-bit/64-bit ELF parser (`elf.rs`) for ART symbol and string resolution from `/system/lib/libart.so`.
* **32-bit NaN-boxed QuickJS:** QuickJS runtime configured with 32-bit pointer tagging for script plugins.
* **Zero-conflict patch layer:** Architecture overrides are handled dynamically via Gradle (`legacy/armv7.init.gradle`) without modifying upstream patches or patch series.

### Declutter & Debloat
* **Story removal:** Option to hide Telegram stories completely from the dialogs list and user profiles.
* **AdGuard tracking filter:** Automatic stripping of tracking tokens from shared URLs.
* **Annoyance toggles:** Hide premium reaction upsells, channel recommendation sheets, trending stickers, and bot menu buttons.
* **Performance tuning:** Disable animated avatars, glass glare effects, and adjust animation speed multipliers.

### Interface & Theming
* **Monet (Material You):** Dynamic color palette support with light, dark, and true AMOLED modes.
* **Classic UI mode:** Toggleable option to revert post-v12.6 floating "liquid glass" surfaces to standard flat headers and panels.
* **Custom font stacks:** Manage font families for the whole application with custom fallback definitions, plus dedicated monospace fonts for code blocks.
* **Material 3 elements:** M3 switches, sliders, FABs, and predictive back animations.
* **Icon packs:** Support for `.icons` packs (SVG/PNG/Lottie) including bundled Solar icons.

### Chat & Media QoL
* **Double-tap actions:** Configurable shortcuts on messages (reply, copy, forward, edit, save).
* **Precise timestamps:** Show seconds in message timestamps.
* **Persistent reply state:** Retains message reply context across peer navigation.
* **Unrestricted media:** Option to view and save timer-restricted media without screenshot blocking.
* **Video & GIF controls:** Original video quality dispatch and seekable GIF timeline controls.

### Extensibility & Plugins (Full Variant)
* **QuickJS sandbox:** Isolated TypeScript/JavaScript runtime for user plugins.
* **Runtime ART hooking:** LSPlant + ShadowHook bridge for client behavior modifications without APK repacking.

---

## Architecture & Upstream Sync

`inu-legacy` maintains clean separation between upstream Inugram code and fork-specific build logic:

* **Patches:** all fork stock changes live in dedicated fork-owned patches at the end of `series`, keeping upstream `.patch` files untouched so upstream Telegram rebases never conflict with fork patch edits.
* **Dynamic Gradle initialization:** [`legacy/armv7.init.gradle`](legacy/armv7.init.gradle) intercepts AGP's DSL at build time, enforcing `abiFilters ['armeabi-v7a']` and parameterizing `cargo-ndk` flags for `buildInuNative`.
* **Automated 6-hour sync workflow:** [`.github/workflows/sync.yml`](.github/workflows/sync.yml) monitors `teidesu/inugram`:
  * Syncs new upstream commits into `main` with [`legacy/sync-upstream.sh`](legacy/sync-upstream.sh) on an isolated staging branch: replays fork work above `upstream/main` cleanly (with safe merge fallback in CI when `SYNC_TOKEN` is unset and fork commits touch `.github/workflows/`), rebuilds `series`, keeps fork workflows and `README.md`, and leaves `main` untouched on any conflict.
  * Starts one run per sync: a CI build for new commits, or the release build when upstream also published a release tag (never both, so the Telegram post appears once).
  * Detects newly published upstream release tags and builds, signs, and publishes matching legacy releases.

---

## Telegram posts

Every `legacy` run ends with one post in the channel, the signed APKs attached:

```
#Release v13.2.2-56-legacy (armeabi-v7a)      (#CI <commit> (armeabi-v7a) for CI builds)

Merged commits (2)
▸ - 9c7930ed • fix(ui): brick walls added     (collapsed quote)

[Release page] [Repository]                   ([Workflow Run] when nothing was released)
```

A line with the status of each job appears under the headline when something failed. Set `TELEGRAM_BOT_TOKEN` (and `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` for the MTProto upload that has no 50 MB limit), add the bot to the channel as an administrator, and override the chat with the repository variable `TELEGRAM_CHAT_ID` if needed (channel IDs start with `-100`). Without the token the workflow skips the post, and a failed post never fails the run.

---

## Building Locally

### Prerequisites
* Linux or macOS
* Node.js 20+ and `pnpm`
* Android SDK (API 36, NDK 27.2 & 29.0, CMake 3.31.6)
* JDK 21 (Temurin recommended)
* Rust toolchain with targets `armv7-linux-androideabi` (32-bit) and/or `aarch64-linux-android` (64-bit)

### Build Pluginless Variant
```sh
pnpm install
pnpm run setup -- --pluginless
# 32-bit (armeabi-v7a)
(cd worktree-pluginless/TMessagesProj/jni/gram-wallet && rustup target add armv7-linux-androideabi)
./gradlew -p worktree-pluginless -I "$PWD/legacy/armv7.init.gradle" :TMessagesProj_App:assembleRelease
# 64-bit (arm64-v8a)
(cd worktree-pluginless/TMessagesProj/jni/gram-wallet && rustup target add aarch64-linux-android)
./gradlew -p worktree-pluginless :TMessagesProj_App:assembleRelease
```

### Build Full Variant (with Plugins)
```sh
pnpm install
pnpm run setup
# 32-bit (armeabi-v7a)
(cd worktree/TMessagesProj/jni/gram-wallet && rustup target add armv7-linux-androideabi)
(cd src/native && rustup target add armv7-linux-androideabi)
./gradlew -p worktree -I "$PWD/legacy/armv7.init.gradle" :TMessagesProj_App:assembleRelease
# 64-bit (arm64-v8a)
(cd worktree/TMessagesProj/jni/gram-wallet && rustup target add aarch64-linux-android)
(cd src/native && rustup target add aarch64-linux-android)
./gradlew -p worktree :TMessagesProj_App:assembleRelease
```

Built APKs are output to:
`worktree*/TMessagesProj_App/build/outputs/apk/release/`

---

## Acknowledgements

* [teidesu/inugram](https://github.com/teidesu/inugram) — Upstream Inugram patchset
* [Telegram Android](https://github.com/TelegramMessenger/Telegram-Android) — Base application
* [NagramX](https://github.com/risin42/NagramX) & [Nekogram](https://github.com/Nekogram/Nekogram) — Ported features and inspirations
* [LSPlant](https://github.com/LSPosed/LSPlant) & [ShadowHook](https://github.com/bytedance/shadowhook) — Native ART hooking runtimes

---

## License

This repository is licensed under the [MIT License](LICENSE).
