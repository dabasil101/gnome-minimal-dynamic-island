import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import {MprisClient} from './mpris.js';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';

const findApp = name => {
    const id = name && Shell.AppSystem.search(name)[0]?.[0];
    return id ? Shell.AppSystem.get_default().lookup_app(id) : null;
};

// Name and icon of the app playing. Browsers often don't report their app, so it's looked up by the
// player's name; YouTube is recognized from the track URL when the player sends one.
function sourceOf(player) {
    const identity = player.identity;
    const app = player.app ?? findApp(identity);
    return {
        name: /youtube\.com|youtu\.be/.test(player.url) ? 'YouTube' : app?.get_name() ?? identity,
        icon: app?.get_icon() ?? 'audio-x-generic-symbolic',
    };
}

const hasTrack = player => !!player.trackTitle && player.status !== 'Stopped';

// Tracks MPRIS media players and hands every one with something to show to the island
export class MediaSource {
    constructor(island) {
        this._island = island;
        this._players = new Map();
        this._playing = new Set();
        this._current = null;

        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'ListNames', null, null, Gio.DBusCallFlags.NONE, -1, null, (connection, res) => {
                try {
                    const [names] = connection.call_finish(res).deepUnpack();
                    names.filter(n => n.startsWith(MPRIS_PREFIX)).forEach(n => this._addPlayer(n));
                } catch (e) {
                    console.warn(`dynamic-island: listing players failed: ${e.message}`);
                }
            });
        // arg0 namespace match must not end with '.'
        this._nameOwnerSub = Gio.DBus.session.signal_subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus',
            'NameOwnerChanged', '/org/freedesktop/DBus', 'org.mpris.MediaPlayer2',
            Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE, (connection, sender, path, iface, signal, params) => {
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (newOwner && !oldOwner)
                    this._addPlayer(name);
            });
    }

    destroy() {
        Gio.DBus.session.signal_unsubscribe(this._nameOwnerSub);
        for (const player of this._players.values())
            player.destroy();
        this._players = null;
        this._playing = null;
        this._current = null;
        this._island = null;
    }

    _update() {
        if (!this._players)
            return;
        try {
            // Every player that has something to show; the island lets you swipe between them
            const entries = [...this._players.entries()]
                .filter(([, player]) => hasTrack(player))
                .map(([busName, player]) => ({player, busName, source: sourceOf(player)}));
            this._island.setPlayers(entries, this._current);
        } catch (e) {
            console.error(`Dynamic Island: reading the players failed: ${e}\n${e.stack}`);
        }
    }

    _onChanged(player) {
        if (!this._players)
            return;
        // A player takes over the island when it STARTS playing (not on every update it sends),
        // so a manual swipe to another player isn't undone by background chatter
        const playing = player.status === 'Playing';
        const started = playing && !this._playing.has(player);
        if (playing)
            this._playing.add(player);
        else
            this._playing.delete(player);
        if (started || !this._current || !hasTrack(this._current))
            this._current = player;
        this._update();
    }

    _onClosed(busName, player) {
        if (!this._players || this._players.get(busName) !== player)
            return;
        this._players.delete(busName);
        this._playing.delete(player);
        player.destroy();
        if (this._current === player) {
            const rest = [...this._players.values()];
            this._current = rest.find(p => p.status === 'Playing') ?? rest.find(hasTrack) ?? rest[0] ?? null;
        }
        this._update();
    }

    _addPlayer(busName) {
        // The ListNames reply can arrive after destroy()
        if (!this._players || this._players.has(busName))
            return;
        const player = new MprisClient(busName, () => this._onChanged(player), () => this._onClosed(busName, player));
        this._players.set(busName, player);
    }
}
