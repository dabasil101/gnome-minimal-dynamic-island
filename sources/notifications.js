import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class NotificationSource {
    constructor(island, settings) {
        this._island = island;
        this._settings = settings;
        this._sources = new Map();

        for (const source of Main.messageTray.getSources())
            this._trackSource(source);

        this._sourceAddedId = Main.messageTray.connect('source-added', (_tray, source) => {
            this._trackSource(source);
        });
    }

    _trackSource(source) {
        if (this._sources.has(source))
            return;

        const notifyId = source.connect('notification-added', (_src, notification) => {
            this._onNotification(source, notification);
        });

        const destroyId = source.connect('destroy', () => {
            this._untrackSource(source);
        });

        this._sources.set(source, {notifyId, destroyId});
    }

    _untrackSource(source) {
        const ids = this._sources.get(source);
        if (!ids)
            return;
        source.disconnect(ids.notifyId);
        source.disconnect(ids.destroyId);
        this._sources.delete(source);
    }

    _onNotification(source, notification) {
        const title = notification.title || source.title || 'Notification';
        const body = notification.body || '';
        const icon = notification.gicon ||
            notification.iconName ||
            source.icon ||
            'preferences-system-notifications-symbolic';

        // 6 seconds before auto-hiding; hovering pauses dismissal and expands the full message.
        // queue: a burst of notifications is shown one after another instead of overwriting each other.
        // Clicking opens the notification's app; right-click just dismisses it.
        this._island.toast(icon, title, {
            body,
            duration: 6000,
            queue: true,
            onClick: () => {
                try {
                    notification.activate();
                } catch (e) {
                    console.warn(`Dynamic Island: could not activate notification: ${e}`);
                }
            },
        });

        if (Main.messageTray._bannerBin)
            Main.messageTray._bannerBin.hide();
    }

    destroy() {
        if (this._sourceAddedId) {
            Main.messageTray.disconnect(this._sourceAddedId);
            this._sourceAddedId = 0;
        }
        for (const source of [...this._sources.keys()])
            this._untrackSource(source);

        if (Main.messageTray._bannerBin)
            Main.messageTray._bannerBin.show();
    }
}
