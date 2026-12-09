<p align="center">
  <img src="docs/banner.svg" alt="Pantry: Self-hosted household inventory and shopping list" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/reeseroyster/pantry/releases/latest/download/pantry-android.apk">
    <img src="https://img.shields.io/badge/Android-Download_APK-34d399?style=for-the-badge&logo=android&logoColor=062117" alt="Download Android APK" />
  </a>
  <a href="https://apps.obtainium.imranr.dev/redirect?r=obtainium://add/https://github.com/reeseroyster/pantry">
    <img src="https://img.shields.io/badge/Obtainium-Auto_Updates-8b5cf6?style=for-the-badge&logo=android&logoColor=ffffff" alt="Get it on Obtainium" />
  </a>
  <a href="https://github.com/reeseroyster/pantry/releases/latest/download/pantry-windows-setup.exe">
    <img src="https://img.shields.io/badge/Windows-Download_EXE-60a5fa?style=for-the-badge&logo=windows&logoColor=062117" alt="Download for Windows" />
  </a>
  <a href="https://github.com/reeseroyster/pantry/releases/latest/download/pantry-macos.dmg">
    <img src="https://img.shields.io/badge/macOS-Download_DMG-e6edf3?style=for-the-badge&logo=apple&logoColor=0d1117" alt="Download for macOS" />
  </a>
  <a href="#downloads">
    <img src="https://img.shields.io/badge/Linux-AppImage_%2F_DEB_%2F_RPM-f59e0b?style=for-the-badge&logo=linux&logoColor=062117" alt="Download for Linux" />
  </a>
</p>

Self-hosted household inventory and shopping list. Track what you have at home, mark items **Low** or **Out** to add them to your shopping list, and restock by barcode or receipt scan. Syncs live across your family's devices with offline support and no cloud accounts.

## Downloads

| Platform | Direct Download | Which one to pick |
| :--- | :--- | :--- |
| **Android** | [pantry-android.apk](https://github.com/reeseroyster/pantry/releases/latest/download/pantry-android.apk) · [Obtainium](https://apps.obtainium.imranr.dev/redirect?r=obtainium://add/https://github.com/reeseroyster/pantry) | Direct APK install, or Obtainium for automatic updates |
| **Windows** | [pantry-windows-setup.exe](https://github.com/reeseroyster/pantry/releases/latest/download/pantry-windows-setup.exe) · [pantry-windows.msi](https://github.com/reeseroyster/pantry/releases/latest/download/pantry-windows.msi) | Use `.exe` for most PCs (`.msi` for managed installs) |
| **macOS** | [pantry-macos.dmg](https://github.com/reeseroyster/pantry/releases/latest/download/pantry-macos.dmg) | Universal build for Apple Silicon and Intel Macs |
| **Linux** | [.AppImage](https://github.com/reeseroyster/pantry/releases/latest/download/pantry-linux.AppImage) · [.deb](https://github.com/reeseroyster/pantry/releases/latest/download/pantry-linux.deb) · [.rpm](https://github.com/reeseroyster/pantry/releases/latest/download/pantry-linux.rpm) | `.deb` for Ubuntu/Debian, `.rpm` for Fedora/RHEL, `.AppImage` for Arch or other distros |
| **iPhone / Web** | No download needed | Open your household invite link in Safari, then tap **Share -> Add to Home Screen** |

All release files are also listed on the [latest release page](https://github.com/reeseroyster/pantry/releases/latest).

## Quick Start

Pick whichever setup fits you best:

### 1. Easiest: Host right from your Computer or Android Phone
No terminal or server required.

1. Download **Pantry** for your computer or Android phone using the buttons above.
2. Open the app and click **Host on This Computer** (or **Host on This Phone**).
3. Create your household name, username, and password.
4. Open **Family** to copy your server link or generate a single-use invite link for family members on your Wi-Fi.

### 2. Always-On Home Server (Docker)
Run Pantry headless on a home server or NAS, then open it in any browser or connect from the apps:

```bash
docker build -t pantry .
docker run -d --name pantry -p 8080:8080 -v pantry_data:/data pantry
```

Open `http://<server-ip>:8080` to create your household admin account.

### 3. Joining on iPhone or Web Browser
1. Open the invite link your household admin sends you in Safari (or any browser).
2. Pick a username and password.
3. Optional on iPhone: tap **Share -> Add to Home Screen** so it opens like a normal app.

## Screenshots

| Inventory (Desktop) | Shopping List (Desktop) |
| :---: | :---: |
| ![Inventory](docs/screenshots/inventory.png) | ![Shopping List](docs/screenshots/shopping.png) |

| Inventory (Mobile) | Shopping List (Mobile) | Barcode & Receipt Scanner |
| :---: | :---: | :---: |
| <img src="docs/screenshots/mobile-inventory.png" width="230" alt="Mobile Inventory" /> | <img src="docs/screenshots/mobile-shopping.png" width="230" alt="Mobile Shopping List" /> | ![Scanner](docs/screenshots/scan.png) |

## Features

- **Automatic shopping list**: Mark any item **Out** or **Low** and it lands in the Shopping tab (Out of Stock on top, Running Low below). Tap items into your cart at the store, then hit **Finish Trip & Restock**.
- **Filter & Sort**: Filter by **In Stock** (to see only what you have on hand), **Running Low**, **Out of Stock**, or category, and sort by manual order, name, quantity, or category.
- **Fast gestures**: Long-press any item to enter Select Mode (Select All, Delete, drag-to-reorder). Swipe left to delete. Tap the gear icon (`⚙`) to edit.
- **Barcode & Receipt Scan**: Native offline barcode and receipt scanning on Android (CameraX + ML Kit) and browser scanning everywhere else.
- **Offline sync**: Keep using Pantry when your host computer is asleep or you are away from Wi-Fi. Changes queue locally and sync automatically when reconnected, with a user-based conflict prompt if two people edited the same item offline.
- **Multi-household switcher**: Save multiple households under **Family** and tap any card to switch instantly.
- **Private family invites**: Single-use invite links, instant member removal, and an admin **Delete Server** option.

## Build from Source

- **Python server** (Python 3.11+): `pip install -r requirements.txt && uvicorn app:app --host 0.0.0.0 --port 8080`
- **Desktop app** (Rust + Node): `cd desktop && npm install && npx tauri build`
- **Android APK** (JDK 17+ & Android SDK): `cd mobile/android && ./gradlew :app:assembleDebug`

## License

MIT
