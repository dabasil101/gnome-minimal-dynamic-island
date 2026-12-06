import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

const PATH = '/org/mpris/MediaPlayer2';
const ROOT = 'org.mpris.MediaPlayer2';
const PLAYER = 'org.mpris.MediaPlayer2.Player';

// Our own MPRIS client. The shell's ui/mpris.js MprisPlayer keeps changing between GNOME versions
// (GNOME 50 dropped its 'closed' signal and leaves its proxies null until they load), so the island
// talks to the player over D-Bus itself. Exposes what the island needs: status, trackTitle, trackArtists,
// trackCoverUrl, length, url, identity, app, playPause(), next(), previous(), raise().
export class MprisClient {
    constructor(busName, onChange, onClose) {
        this.busName = busName;
        this._onChange = onChange;
        this._onClose = onClose;
        this._root = null;
        this._player = null;
        this._closed = false;
        this._cancellable = new Gio.Cancellable();
        this._load(ROOT, proxy => (this._root = proxy));
        this._load(PLAYER, proxy => (this._player = proxy));
    }

    _load(iface, assign) {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null, this.busName, PATH, iface,
            this._cancellable, (source, res) => {
                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.warn(`dynamic-island: ${this.busName} unavailable: ${e.message}`);
                        this._close();
                    }
                    return;
                }
                assign(proxy);
                if (!proxy.g_name_owner) {
                    this._close();
                    return;
                }
                proxy.connectObject(
                    'g-properties-changed', () => this._onChange(),
                    'notify::g-name-owner', () => (proxy.g_name_owner ? this._onChange() : this._close()),
                    this);
                this._onChange();
            });
    }

    _close() {
        if (this._closed)
            return;
        this._closed = true;
        this._onClose();
    }

    destroy() {
        this._cancellable.cancel();
        this._root?.disconnectObject(this);
        this._player?.disconnectObject(this);
        this._root = null;
        this._player = null;
        this._onChange = () => {};
        this._onClose = () => {};
    }

    _metadata() {
        try {
            return this._player?.get_cached_property('Metadata')?.recursiveUnpack() ?? {};
        } catch (e) {
            return {};
        }
    }

    get status() {
        return this._player?.get_cached_property('PlaybackStatus')?.unpack() ?? 'Stopped';
    }

    get url() {
        return String(this._metadata()['xesam:url'] ?? '');
    }

    // Players that send no title (VLC with a plain video file) fall back to the file name
    get trackTitle() {
        const title = this._metadata()['xesam:title'];
        if (title)
            return String(title);
        const url = this.url;
        if (url.startsWith('file://')) {
            try {
                return decodeURIComponent(url.split('/').pop()).replace(/\.[^.]+$/, '');
            } catch (e) {
                return '';
            }
        }
        return '';
    }

    get trackArtists() {
        const artist = this._metadata()['xesam:artist'];
        if (Array.isArray(artist))
            return artist.map(String);
        return artist ? [String(artist)] : [];
    }

    get trackCoverUrl() {
        return String(this._metadata()['mpris:artUrl'] ?? '');
    }

    get length() {
        return Number(this._metadata()['mpris:length'] ?? 0) || 0;
    }

    get identity() {
        return this._root?.get_cached_property('Identity')?.unpack() ?? '';
    }

    get app() {
        const entry = this._root?.get_cached_property('DesktopEntry')?.unpack();
        return entry ? Shell.AppSystem.get_default().lookup_app(`${entry}.desktop`) : null;
    }

    _call(proxy, method) {
        if (!proxy)
            return;
        try {
            proxy.call(method, new GLib.Variant('()', []), Gio.DBusCallFlags.NONE, 1000, null, (p, res) => {
                try {
                    p.call_finish(res);
                } catch (e) {
                    console.warn(`dynamic-island: ${method} on ${this.busName} failed: ${e.message}`);
                }
            });
        } catch (e) {
            console.warn(`dynamic-island: ${method} failed: ${e.message}`);
        }
    }

    playPause() { this._call(this._player, 'PlayPause'); }
    next() { this._call(this._player, 'Next'); }
    previous() { this._call(this._player, 'Previous'); }

    raise() {
        if (this._root && this._root.get_cached_property('CanRaise')?.unpack() !== false)
            this._call(this._root, 'Raise');
        else
            this.app?.activate();
    }
}
