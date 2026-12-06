# Dynamic Island for GNOME

<img src="icon.png" width="96" alt="">

<img width="500" height="269" alt="image" src="https://github.com/user-attachments/assets/39bb63b9-f8fb-444c-bd9d-0f3f877631af" />
<img width="500" height="269" alt="image" src="https://github.com/user-attachments/assets/10144d60-060b-4ad1-964d-82738655068a" />
<img width="500" height="269" alt="image" src="https://github.com/user-attachments/assets/9b18daea-04c7-4418-a638-b9b4c3043667" />

<img width="500" height="269" alt="image" src="https://github.com/user-attachments/assets/8ea98f0d-ac8b-4940-aafc-eaeee3c50711" />


## ✨ Overview

This project transforms the standard GNOME 50 desktop environment into a cohesive, minimalist, macOS-inspired interface. Built on top of [`basskibo/linux_dynamic_island`](https://github.com/basskibo/linux_dynamic_island), this configuration integrates the Dynamic Island directly into a completely transparent top panel, catches system notifications natively, and unifies the styling across media playback, system alerts, and the GNOME Control Center.

### Key Customizations
* **Flush Top-Bar Integration:** Modified `island.js` positioning logic (`_reposition()`) to place the `Top center` pill directly inline with the top panel elements rather than floating below the panel height.
* **System Notification Interception (`sources/notifications.js`):** Added a custom `NotificationSource` module that hooks into `Main.messageTray` to intercept incoming desktop notifications, route them into the Dynamic Island toast system, and suppress duplicate default banner popups.
* **Interactive Hover Expansion & Auto-Pause:** Enhanced `island.js` so notification toasts stay visible for **6 seconds**, pause auto-dismissal while hovered, and smoothly spring open into a rounded multi-line card (capped at 2 lines with ellipsis truncation).
* **Unified Pill Geometry (`stylesheet.css`):** Standardized padding and icon sizing across `.di-toast` and `.di-island` so system alerts (notifications, battery, volume) match the slim vertical profile of the resting music player pill.
* **Transparent Top Panel & Dark Frosted Quick Settings:** Styled `#panel` to be fully transparent with crisp high-contrast foreground text/shadows, paired with a custom `MinimalDark` GNOME Shell theme for the Quick Settings control center and Calendar popover.

---

## 🛠️ Setup & Installation

### 1. Prerequisites
Ensure you have **GNOME Shell** and the **Extension Manager** (or `gnome-extensions` CLI) installed, along with the **User Themes** extension for custom Quick Settings styling:
```bash
sudo apt install gnome-shell-extension-manager gnome-shell-extensions libnotify-bin
```

### 2. Install & Patch the Dynamic Island Extension
1. Install the base `dynamic-island@bjagetic` extension into `~/.local/share/gnome-shell/extensions/dynamic-island@bjagetic/`.
2. Place `notifications.js` inside the `sources/` directory (`~/.local/share/gnome-shell/extensions/dynamic-island@bjagetic/sources/notifications.js`) and register `NotificationSource` in `extension.js`.
3. Apply the custom positioning (`y = monitor.y + margin`), hover-expansion toast logic in `island.js`, and slim pill rules in `stylesheet.css`.
4. Set the extension's **Position → Location** to **`Top center`** with **Distance from edge** set to **`3`**.

### 3. Apply the MinimalDark Shell Theme (Quick Settings & Calendar)
1. Enable the **User Themes** extension in Extension Manager.
2. Create the theme directory and copy your custom `gnome-shell.css`:
   ```bash
   mkdir -p ~/.local/share/themes/MinimalDark/gnome-shell/
   # Place your custom gnome-shell.css inside this folder
   ```
3. Activate the theme:
   ```bash
   gsettings set org.gnome.shell.extensions.user-theme name "MinimalDark"
   ```

### 4. Reload & Test
Log out and log back in (`gnome-session-quit --logout --no-prompt`) so GNOME Shell loads all modified ES modules and CSS rules, then test notification interception:
```bash
notify-send "Zelox Build" "Your production bundle finished compiling with zero warnings and is now live on the edge network."
```

---

## ⚠️ Expected Errors & Troubleshooting

| Error / Issue | Cause | Resolution |
| :--- | :--- | :--- |
| **`ImportError: Unable to load file from .../sources/notifications.js: No such file or directory`** | `notifications.js` was placed in the root extension directory instead of the `sources/` folder. | Move the file into `sources/` (`mv notifications.js sources/`) and re-enable the extension. |
| **Edits to `island.js` or `notifications.js` don't take effect after toggling the extension** | On Wayland, GNOME Shell caches ES module imports in memory for the entire session. Disabling/enabling only re-runs `extension.js`. | **Log out and log back in** to start a fresh GNOME Shell session and flush the ES module cache. |
| **Long notification text clips at the bottom of the expanded pill** | Setting `ellipsize = Pango.EllipsizeMode.NONE` allows vertical overflow inside a `clip_to_allocation: true` container. | Use `Pango.EllipsizeMode.END` with `line_wrap = true` and set `max-height: 38px;` on `.di-toast-body` in `stylesheet.css`. |
| **Notification or battery pills look thicker than the collapsed music pill** | `.di-toast` defaults to taller vertical padding and `22px` icons compared to `panelCompact`. | Override `.di-toast` padding to `3px 12px 3px 8px !important` and `.di-toast-icon` to `16px` in `stylesheet.css`. |
| **Quick Settings or Calendar remain light-themed** | The **User Themes** extension is disabled or GNOME Shell hasn't reloaded the stylesheet. | Enable **User Themes**, verify `gsettings get org.gnome.shell.extensions.user-theme name` returns `'MinimalDark'`, and log out/in. |

---

## 📁 Project Structure

```text
~/.local/share/gnome-shell/extensions/dynamic-island@bjagetic/
├── extension.js               # Registers Media, Battery, Recording, Bluetooth, Progress & Notification sources
├── island.js                  # Core pill layout, spring animations, top-bar positioning & hover-to-expand toasts
├── stylesheet.css             # Transparent #panel overrides, slim toast sizing & multi-line truncation rules
└── sources/
    └── notifications.js       # Intercepts Main.messageTray alerts and routes them to island.toast()

~/.local/share/themes/MinimalDark/gnome-shell/
└── gnome-shell.css            # Dark frosted-glass styling for Quick Settings & Calendar popovers
```