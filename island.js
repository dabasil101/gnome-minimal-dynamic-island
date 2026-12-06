import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BAR_W = 170;
const SPACING = 12;
const SWIPE_DISTANCE = 45;   // px of sideways drag that switches player
const MAX_QUEUE = 5;         // notifications waiting for their turn

const ART_RADIUS = {
    circle: size => size / 2,
    rounded: size => size / 4,
    square: () => 0,
};

// Resting and expanded layouts from the settings. padding is [top, right, bottom, left].
// A negative width tightens the resting island (less padding and spacing), handy around the clock.
function buildLayouts(settings) {
    const tighten = Math.max(0, -settings.get_int('width'));
    const shape = settings.get_string('art-shape');
    const radius = (size, auto) => (ART_RADIUS[shape] ?? auto)(size);
    const small = settings.get_int('art-size');
    const big = settings.get_int('art-size-expanded');
    const panelPad = Math.max(0, 3 - (small - 26) / 2);
    const compact = {
        radius: small / 2 + 5,
        padding: [5, Math.max(0, 14 - tighten), 5, 5],
        spacing: Math.max(0, SPACING - tighten),
        artSize: small,
        artRadius: radius(small, ART_RADIUS.circle),
    };
    return {
        compact,
        // Slimmer resting island so it fits inside the top bar, a bigger cover eats into the padding first
        panelCompact: {...compact, padding: [panelPad, Math.max(0, 12 - tighten), panelPad, 3]},
        // "Nothing to show" pill: no cover, so the padding is even on both sides
        idle: {...compact, padding: [5, 14, 5, 14]},
        panelIdle: {...compact, padding: [panelPad, 12, panelPad, 12]},
        expanded: {radius: 30, padding: [12, 16, 12, 12], spacing: SPACING, artSize: big, artRadius: radius(big, ART_RADIUS.rounded), expanded: true},
    };
}

const ART_BORDER = {
    subtle: () => '1px solid rgba(255,255,255,0.3)',
    white: () => '2px solid #fff',
    accent: settings => `2px solid ${settings.get_string('accent-color')}`,
};

// Top bar positions: [panel box, index in box, which way the expanded island grows (0 right, 1 left)].
// 'panel-notch' wraps around the clock like the iPhone island around the camera.
const PANEL_SLOTS = {
    'panel-notch': ['_centerBox', 0, null],
    'panel-left': ['_leftBox', -1, 0],
    'panel-center-left': ['_centerBox', 0, 1],
    'panel-center-right': ['_centerBox', -1, 0],
    'panel-right': ['_rightBox', 0, 1],
};

// Damped spring (response 0.45s, damping 0.78 → ~2% overshoot), t in seconds → progress
const OMEGA = 2 * Math.PI / 0.45;
const ZETA = 0.78;
const OMEGA_D = OMEGA * Math.sqrt(1 - ZETA * ZETA);
const spring = t => 1 - Math.exp(-ZETA * OMEGA * t) * (Math.cos(OMEGA_D * t) + ZETA * OMEGA / OMEGA_D * Math.sin(OMEGA_D * t));
const lerp = (a, b, p) => a + (b - a) * p;

// Visualizer size per shape; levels animate toward random targets while playing
const EQ_WIDTH = {bars: 21, spectrum: 30, segments: 23, solid: 30, wave: 30, ribbon: 30};
const EQ_HEIGHT = 18;
const EQ_LEVELS = 8;

const ICONS = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('icons');
const icon = name => new Gio.FileIcon({file: ICONS.get_child(`${name}.svg`)});

// Gradient for the accent: the top is shifted toward yellow and lighter, so #ff6a00 gives the original #ffc24a → #ff6a00
function accentGradient(hex) {
    const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
    const [r, g, b] = rgb;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
    const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
    const h = !d ? 0 : max === r ? (g - b) / d : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    const hue = (h * 60 + 15 + 360) % 360, light = Math.min(l + 0.14, 0.9);
    const a = s * Math.min(light, 1 - light);
    const k = n => (n + hue / 30) % 12;
    return [[0, 8, 4].map(n => light - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))), rgb];
}

function roundedRect(cr, x, y, w, h) {
    const r = Math.min(w, h) / 2;
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

const toGicon = icon => typeof icon === 'string' ? new Gio.ThemedIcon({name: icon}) : icon;

export const Island = GObject.registerClass(
class Island extends St.BoxLayout {
    _init(settings) {
        super._init({
            style_class: 'di-island',
            reactive: true,
            track_hover: true,
            visible: false,
            clip_to_allocation: true,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._settings = settings;
        this._player = null;
        this._hasMusic = false;
        this._expanded = false;
        this._shown = false;
        this._trackKey = null;
        this._indicators = new Map();
        this._toastActive = false;
        this._toastId = 0;
        this._toastQueue = [];
        this._toastCurrent = null;
        this._toastClick = null;
        this._hoverId = 0;
        this._entries = [];          // every player with something to show: {player, busName, source}
        this._selected = null;       // the player the island is showing
        this._lastPreferred = null;
        this._idleShown = false;
        this._pressX = null;
        this._dragged = false;
        this._scrollDelta = 0;
        this._lastScroll = 0;
        this._progressId = 0;
        this._trackLength = 0;
        this._busName = null;
        this._actions = new Map();   // clickable actor -> callback (controls, chips), activated in the release handler
        this._timeline = null;
        this._layouts = buildLayouts(settings);
        this._layout = this._layouts.compact;
        this._geometry = this._layout;
        this._slot = null;
        this._position = null;
        this._restWidth = 0;
        this._artBackground = '';
        this._artCancellable = new Gio.Cancellable();
        this._levels = new Array(EQ_LEVELS).fill(0);
        this._targets = new Array(EQ_LEVELS).fill(0);
        this._phase = 0;
        this._accent = accentGradient(settings.get_string('accent-color'));

        this._art = new St.Bin({style_class: 'di-art', pivot_point: new Graphene.Point({x: 0.5, y: 0.5})});
        this.add_child(this._art);

        // Gap the clock shows through in notch mode
        this._notch = new St.Widget({visible: false, x_expand: true});
        this._notch.connect('notify::x', () => this._reposition());

        this._text = new St.BoxLayout({style_class: 'di-text', vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._source = new St.BoxLayout({style_class: 'di-source', visible: false});
        this._sourceIcon = new St.Icon({style_class: 'di-source-icon'});
        this._sourceLabel = new St.Label({style_class: 'di-source-label', y_align: Clutter.ActorAlign.CENTER});
        this._source.add_child(this._sourceIcon);
        this._source.add_child(this._sourceLabel);
        this._text.add_child(this._source);
        this._title = new St.Label({style_class: 'di-title'});
        this._artist = new St.Label({style_class: 'di-artist', visible: false});
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._artist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._text.add_child(this._title);
        this._text.add_child(this._artist);

        // Track position (details view only)
        this._progress = new St.Widget({style_class: 'di-progress', visible: false, x_expand: true, layout_manager: new Clutter.BinLayout()});
        this._progressFill = new St.Widget({style_class: 'di-progress-fill', width: 0, x_align: Clutter.ActorAlign.START});
        this._progress.add_child(this._progressFill);
        this._text.add_child(this._progress);
        this._styleProgress();

        // One dot per player, the active one is stretched (swipe to change)
        this._dots = new St.BoxLayout({style_class: 'di-dots', visible: false, x_align: Clutter.ActorAlign.CENTER});
        this._text.add_child(this._dots);
        this.add_child(this._text);
        this.add_child(this._notch);

        this._eq = new St.DrawingArea({height: EQ_HEIGHT, y_align: Clutter.ActorAlign.CENTER});
        this._eq.connect('repaint', area => this._drawEq(area));
        this._eq.width = this._eqWidth();
        this.add_child(this._eq);
        this._eqTimeline = new Clutter.Timeline({actor: this._eq, duration: 1000, repeat_count: -1});
        this._eqTimeline.connect('new-frame', () => this._stepEq(this._eqTimeline.get_delta() / 1000));
        this._eqTimeline.start();

        this._controls = new St.BoxLayout({visible: false, y_align: Clutter.ActorAlign.CENTER});
        this._controls.add_child(this._button('previous', () => this._player?.previous()));
        this._playButton = this._button('pause', () => this._player?.playPause());
        this._playButton.add_style_class_name('di-play');
        this._controls.add_child(this._playButton);
        this._controls.add_child(this._button('next', () => this._player?.next()));
        this.add_child(this._controls);

        this._indicatorBox = new St.BoxLayout({style_class: 'di-indicators', visible: false, y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._indicatorBox);

        this._toastBox = new St.BoxLayout({style_class: 'di-toast', visible: false, y_align: Clutter.ActorAlign.CENTER});
        this._toastIcon = new St.Icon({style_class: 'di-toast-icon'});
        this._toastBar = new St.Widget({
            style_class: 'di-level',
            width: BAR_W,
            y_align: Clutter.ActorAlign.CENTER,
            layout_manager: new Clutter.BinLayout(),
        });
        this._toastFill = new St.Widget({style_class: 'di-level-fill', width: 0});
        this._toastBar.add_child(this._toastFill);
        // this._toastLabel = new St.Label({style_class: 'di-toast-label', y_align: Clutter.ActorAlign.CENTER});
        // this._toastLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        
        // this._toastBox.add_child(this._toastIcon);
        // this._toastBox.add_child(this._toastBar);
        // this._toastBox.add_child(this._toastLabel);
        // this.add_child(this._toastBox);
        this._toastText = new St.BoxLayout({vertical: true, y_align: Clutter.ActorAlign.CENTER});
        this._toastLabel = new St.Label({style_class: 'di-toast-label'});
        this._toastLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        // this._toastBody = new St.Label({style_class: 'di-artist', visible: false});
        // this._toastBody.clutter_text.line_wrap = true;
        // this._toastBody.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        this._toastBody = new St.Label({ style_class: 'di-artist di-toast-body', visible: false });
        this._toastBody.clutter_text.line_wrap = true;
        this._toastBody.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._toastBody.clutter_text.ellipsize = Pango.EllipsizeMode.END;
      
        this._toastText.add_child(this._toastLabel);
        this._toastText.add_child(this._toastBody);

        this._toastBox.add_child(this._toastIcon);
        this._toastBox.add_child(this._toastBar);
        this._toastBox.add_child(this._toastText);
        this.add_child(this._toastBox);

        this._idleBox = new St.BoxLayout({visible: false, y_align: Clutter.ActorAlign.CENTER});
        this._idleBox.add_child(new St.Label({style_class: 'di-idle-label', text: 'Nothing to show', y_align: Clutter.ActorAlign.CENTER, y_expand: true}));
        this.add_child(this._idleBox);

        this._place();
        this._applyGeometry(this._compact());

        this.connect('notify::hover', () => this._onHover());
        this.connect('notify::width', () => this._reposition());
        this.connect('notify::height', () => this._reposition());
        this.connect('destroy', () => this._onDestroy());
        Main.layoutManager.connectObject('monitors-changed', () => this._reposition(), this);
        global.display.connectObject('in-fullscreen-changed', () => this._refresh(), this);
        settings.connectObject(
            'changed::position', () => this._place(),
            'changed::eq-style', () => this._setEqStyle(),
            'changed::width', () => this._updateLayouts(),
            'changed::art-size', () => this._updateLayouts(),
            'changed::art-size-expanded', () => this._updateLayouts(),
            'changed::art-shape', () => this._updateLayouts(),
            'changed::art-border', () => this._applyGeometry(this._geometry),
            'changed::art-compact', () => this._refresh(),
            'changed::art-spin', () => this._syncSpin(),
            'changed::text-width', () => this._refresh(),
            'changed::expanded-width', () => this._refresh(),
            'changed::show-idle', () => this._refresh(),
            'changed::hide-fullscreen', () => this._refresh(),
            'changed::accent-color', () => {
                this._accent = accentGradient(settings.get_string('accent-color'));
                this._styleProgress();
                this._eq.queue_repaint();
                this._applyGeometry(this._geometry);
            },
            'changed', () => this._reposition(), this);
        this._eqId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 260, () => this._tickEq());
    }

    _onDestroy() {
        GLib.source_remove(this._eqId);
        this._eqTimeline.stop();
        if (this._toastId)
            GLib.source_remove(this._toastId);
        if (this._hoverId)
            GLib.source_remove(this._hoverId);
        this._timeline?.stop();
        this._artCancellable.cancel();
        if (this._progressId)
            GLib.source_remove(this._progressId);
        global.display.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._settings.disconnectObject(this);
        Main.panel.statusArea.dateMenu?.container.disconnectObject(this);
        Main.panel.statusArea.dateMenu?.disconnectObject(this);
        Main.panel.statusArea.dateMenu?.menu.disconnectObject(this);
    }

    // The slot is our parent: destroying it from the destroy handler makes Clutter destroy us twice and abort the shell
    destroy() {
        const slot = this._slot;
        this._slot = null;
        super.destroy();
        slot?.destroy();
    }

    _isNotch() {
        return !!this._slot && this._position === 'panel-notch' && !!Main.panel.statusArea.dateMenu;
    }

    _expandedGeometry() {
        const expanded = this._layouts.expanded;
        // In notch mode the clock sits in the top of the expanded island
        if (!this._isNotch())
            return expanded;
        const padding = [...expanded.padding];
        padding[0] += Main.panel.height;
        // Hangs from the top edge like the macOS notch: square top, round bottom
        return {...expanded, padding, topRadius: 0};
    }

    _compact() {
        const layouts = this._layouts;
        if (this._idleShown)
            return this._slot ? layouts.panelIdle : layouts.idle;
        return this._slot ? layouts.panelCompact : layouts.compact;
    }

    _updateLayouts() {
        this._layouts = buildLayouts(this._settings);
        this._refresh();
    }

    // Vinyl mode: the cover turns while playing and stops where it is when paused
    _syncSpin() {
        const enabled = this._settings.get_boolean('art-spin');
        const spin = enabled && this._hasMusic && this._player?.status === 'Playing';
        if (spin === !!this._art.get_transition('di-spin'))
            return;
        if (spin) {
            // Plain transition, not ease(): ease() keeps the shell in "busy" mode for as long as it runs
            const angle = this._art.rotation_angle_z % 360;
            const transition = new Clutter.PropertyTransition({
                property_name: 'rotation-angle-z',
                duration: 8000,
                repeat_count: -1,
                progress_mode: Clutter.AnimationMode.LINEAR,
            });
            transition.set_from(angle);
            transition.set_to(angle + 360);
            this._art.add_transition('di-spin', transition);
        } else {
            this._art.remove_transition('di-spin');
            if (!enabled)
                this._art.rotation_angle_z = 0;
        }
    }

    // Puts the island in a top bar slot, or floating as top chrome for the screen positions
    _place() {
        const position = this._settings.get_string('position');
        if (position === this._position)
            return;
        this._position = position;
        Main.panel.statusArea.dateMenu?.container.disconnectObject(this);
        Main.panel.statusArea.dateMenu?.disconnectObject(this);
        Main.panel.statusArea.dateMenu?.menu.disconnectObject(this);
        if (this._slot) {
            this._slot.remove_child(this);
            this._slot.destroy();
            this._slot = null;
        } else if (this.get_parent()) {
            Main.layoutManager.removeChrome(this);
        }

        const target = PANEL_SLOTS[position];
        if (target) {
            // Empty slot reserves room for the resting island; the expanded island overlaps its neighbours
            this._slot = new St.Widget({width: 0});
            this._slot.connect('notify::width', () => this._reposition());
            Main.panel[target[0]].insert_child_at_index(this._slot, target[1]);
            this._slot.add_child(this);
            if (this._isNotch()) {
                const clock = Main.panel.statusArea.dateMenu.container;
                const sync = () => {
                    this._notch.width = clock.width;
                    this._reposition();
                };
                clock.connectObject('notify::width', sync, 'notify::x', sync, this);
                const dateMenu = Main.panel.statusArea.dateMenu;
                dateMenu.connectObject('notify::hover', () => this._onHover(), this);
                dateMenu.menu.connectObject('open-state-changed', () => this._onHover(), this);
                sync();
            }
        } else {
            Main.layoutManager.addTopChrome(this);
        }
        // Reparenting cuts the show animation short, which would leave a shown island invisible
        if (this._shown) {
            this.remove_all_transitions();
            this.set({opacity: 255, scale_x: 1, scale_y: 1});
        }
        this._refresh();
    }

    _fitSlot() {
        // The notch island sits behind the clock, so it takes no room in the top bar
        if (this._slot && !this._layout.expanded && !this._isNotch())
            this._slot.ease({width: this._shown ? this._restWidth : 0, duration: 300, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    // The callback of the control or chip under this actor, if any
    _actionAt(actor) {
        for (let a = actor; a && a !== this; a = a.get_parent()) {
            const action = this._actions.get(a);
            if (action)
                return action;
        }
        return null;
    }

    _canSwipe() {
        return this._expanded && !this._toastActive && this._entries.length > 1;
    }

    // Puts a dragged island back where it was
    _endDrag(snap) {
        const dragged = this._dragged;
        this._pressX = null;
        this._dragged = false;
        if (snap && dragged) {
            for (const actor of [this._text, this._art])
                actor.ease({translation_x: 0, duration: 220, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    vfunc_button_press_event(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        this._pressX = event.get_coords()[0];
        this._dragged = false;
        return Clutter.EVENT_STOP;
    }

    // Dragging sideways in the details view moves the content with the pointer (rubber band)
    vfunc_motion_event(event) {
        if (this._pressX === null || !this._canSwipe())
            return Clutter.EVENT_PROPAGATE;
        const dx = event.get_coords()[0] - this._pressX;
        if (Math.abs(dx) > 6)
            this._dragged = true;
        if (this._dragged) {
            this._text.translation_x = dx * 0.35;
            this._art.translation_x = dx * 0.35;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // Two-finger swipe on a touchpad (or a horizontal wheel) switches player too
    vfunc_scroll_event(event) {
        if (!this._canSwipe())
            return Clutter.EVENT_PROPAGATE;
        const direction = event.get_scroll_direction();
        const D = Clutter.ScrollDirection;
        let step = 0;
        if (direction === D.SMOOTH) {
            const [dx, dy] = event.get_scroll_delta();
            if (Math.abs(dx) <= Math.abs(dy))
                return Clutter.EVENT_PROPAGATE;
            this._scrollDelta += dx;
            if (Math.abs(this._scrollDelta) > 8)
                step = Math.sign(this._scrollDelta);
        } else if (direction === D.RIGHT || direction === D.DOWN) {
            step = 1;
        } else if (direction === D.LEFT || direction === D.UP) {
            step = -1;
        }
        if (step) {
            this._scrollDelta = 0;
            const now = GLib.get_monotonic_time() / 1000;
            if (now - this._lastScroll > 400) {
                this._lastScroll = now;
                this._cycle(step);
            }
        }
        return Clutter.EVENT_STOP;
    }

    vfunc_button_release_event(event) {
        const button = event.get_button();
        const dx = this._pressX === null ? 0 : event.get_coords()[0] - this._pressX;
        const dragged = this._dragged;
        const swipe = dragged && this._canSwipe() && Math.abs(dx) >= SWIPE_DISTANCE;
        this._endDrag(!swipe);

        // Swipe left = next player, swipe right = previous
        if (swipe) {
            this._cycle(dx < 0 ? 1 : -1);
            return Clutter.EVENT_STOP;
        }
        if (dragged)
            return Clutter.EVENT_STOP;

        if (button === Clutter.BUTTON_SECONDARY && this._toastActive) {
            this._dismissToast();
            return Clutter.EVENT_STOP;
        }
        if (button === Clutter.BUTTON_MIDDLE) {
            if (!this._toastActive)
                this._player?.playPause();
            return Clutter.EVENT_STOP;
        }
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        // Play/pause/next/previous and the recording chip
        const action = this._actionAt(event.get_source());
        if (action) {
            action();
            return Clutter.EVENT_STOP;
        }

        // A toast owns the click: a notification opens its app, volume/charger just close.
        // (It used to fall through to the player, which is why notifications opened the music app.)
        if (this._toastActive) {
            const click = this._toastClick;
            this._dismissToast();
            click?.();
            return Clutter.EVENT_STOP;
        }
        // First click opens the details, the next one opens the player
        if (!this._expanded && this._hasMusic && this._settings.get_string('expand-on') !== 'hover') {
            this._setExpanded(true);
            return Clutter.EVENT_STOP;
        }
        if (this._hasMusic)
            this._player?.raise();
        return Clutter.EVENT_STOP;
    }

    _button(name, callback) {
        // A plain actor, not St.Button: its own 'clicked' never reached us on GNOME 50, so the island activates it
        const button = new St.Bin({style_class: 'di-btn', reactive: true, track_hover: true, child: new St.Icon({gicon: icon(name)})});
        this._actions.set(button, callback);
        return button;
    }

    // entries: every player with something to show, [{player, busName, source: {name, icon}}].
    // preferred is the player that most recently started playing; it takes over the island
    // unless you picked another one by swiping.
    setPlayers(entries, preferred) {
        try {
            this._setPlayers(entries, preferred);
        } catch (e) {
            console.error(`Dynamic Island: showing the player failed: ${e}\n${e.stack}`);
        }
    }

    _setPlayers(entries, preferred) {
        this._entries = entries;
        const has = p => !!p && entries.some(e => e.player === p);
        if (preferred !== this._lastPreferred) {
            this._lastPreferred = preferred;
            if (has(preferred))
                this._selected = preferred;
        }
        if (!has(this._selected))
            this._selected = (has(preferred) ? preferred : entries[0]?.player) ?? null;
        this._applySelected(0);
    }

    // step: +1 next player, -1 previous
    _cycle(step) {
        const count = this._entries.length;
        if (count < 2)
            return;
        const index = this._entries.findIndex(e => e.player === this._selected);
        this._selected = this._entries[(index + step + count) % count].player;
        this._applySelected(step);
    }

    // dir is the swipe direction, it decides which way the content slides
    _applySelected(dir) {
        const entry = this._entries.find(e => e.player === this._selected);
        const player = entry?.player ?? null;
        const switched = player !== this._player;
        this._player = player;
        this._busName = entry?.busName ?? null;
        this._hasMusic = !!player && !!player.trackTitle && player.status !== 'Stopped';
        if (this._hasMusic) {
            this._playButton.child.gicon = icon(player.status === 'Playing' ? 'pause' : 'play');
            this._sourceIcon.gicon = toGicon(entry.source.icon);
            this._sourceLabel.text = entry.source.name;
            this._source.visible = this._expanded && !!entry.source.name;
            const key = `${player.trackTitle}\n${player.trackArtists.join(', ')}\n${player.trackCoverUrl}`;
            if (key !== this._trackKey) {
                this._trackKey = key;
                this._swapTrack(player, switched ? dir : 0);
            }
        }
        this._updateDots();
        this._refresh();
        this._syncSpin();
        this._tickEq();
    }

    _updateDots() {
        const count = this._entries.length;
        const index = Math.max(0, this._entries.findIndex(e => e.player === this._selected));
        if (this._dots.get_n_children() !== count) {
            this._dots.destroy_all_children();
            for (let i = 0; i < count; i++)
                this._dots.add_child(new St.Widget({style_class: 'di-dot'}));
        }
        this._dots.get_children().forEach((dot, i) => {
            if (i === index)
                dot.add_style_class_name('di-dot-active');
            else
                dot.remove_style_class_name('di-dot-active');
        });
    }

    _styleProgress() {
        this._progressFill.style = `background-color: ${this._settings.get_string('accent-color')};`;
    }

    // ── track position ──
    _lengthOf(player) {
        return player?.length ?? 0;
    }

    // Polls the position only while the bar is on screen and the player is playing
    _syncProgress() {
        if (!this._progress.visible) {
            if (this._progressId) {
                GLib.source_remove(this._progressId);
                this._progressId = 0;
            }
            return;
        }
        this._pollPosition();
        const playing = this._player?.status === 'Playing';
        if (playing && !this._progressId) {
            this._progressId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                this._pollPosition();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!playing && this._progressId) {
            GLib.source_remove(this._progressId);
            this._progressId = 0;
        }
    }

    _pollPosition() {
        if (!this._busName || !this._trackLength)
            return;
        Gio.DBus.session.call(this._busName, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'Position']), new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE, 500, this._artCancellable, (connection, res) => {
                try {
                    const position = Number(connection.call_finish(res).deepUnpack()[0].deepUnpack());
                    const fraction = Math.max(0, Math.min(position / this._trackLength, 1));
                    this._progressFill.ease({
                        width: Math.round(this._progress.width * fraction),
                        duration: this._player?.status === 'Playing' ? 950 : 150,
                        mode: Clutter.AnimationMode.LINEAR,
                    });
                } catch (e) {
                    // Player without a Position property, closed, or the island is gone
                }
            });
    }

    // ── toasts ──
    // Temporary takeover of the island (volume, charger, Bluetooth, notifications).
    // opts: {level, color, duration, body, onClick, queue, sweep}
    //   queue: wait behind the toast on screen instead of replacing it (notifications)
    //   sweep: the level bar fills from the right edge to the left (charger)
    toast(icon, text, opts = {}) {
        if (this._toastActive) {
            if (opts.queue) {
                if (this._toastQueue.length < MAX_QUEUE)
                    this._toastQueue.push([icon, text, opts]);
                return;
            }
            // Quick toasts cut in front, a notification they interrupt comes back afterwards
            if (this._toastCurrent?.queue)
                this._toastQueue.unshift(this._toastCurrent.args);
        }
        this._showToast(icon, text, opts, false);
    }

    _showToast(icon, text, opts, fade) {
        const {level = null, color = null, duration = 2500, body = '', onClick = null, queue = false, sweep = false} = opts;
        this._toastCurrent = {args: [icon, text, opts], queue};
        this._toastClick = onClick;
        this._toastIcon.gicon = toGicon(icon);
        this._toastIcon.style = color ? `color: ${color};` : null;
        this._toastLabel.text = text;
        this._toastLabel.visible = !!text;
        this._toastBody.text = body;
        this._toastBar.visible = level !== null;
        if (level !== null) {
          const width = Math.round(BAR_W * Math.max(0, Math.min(level, 1)));
          this._toastFill.remove_all_transitions();
          this._toastFill.style = color ? `background-color: ${color};` : null;
          this._toastFill.x_align = sweep ? Clutter.ActorAlign.END : Clutter.ActorAlign.START;
          if (sweep) {
              this._toastFill.width = 0;
              this._toastFill.ease({width, duration: 750, delay: 200, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
          } else {
              this._toastFill.ease({width, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
          }
      }
        const wasActive = this._toastActive;
        this._toastActive = true;
        if (this._toastId)
            GLib.source_remove(this._toastId);
        this._toastId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, duration, () => {
            if (this.hover)
                return GLib.SOURCE_CONTINUE;
            this._toastId = 0;
            this._finishToast();
            return GLib.SOURCE_REMOVE;
        });
        this._refresh();
        if (!wasActive || fade) {
            this._toastBox.opacity = 0;
            this._toastBox.ease({opacity: 255, duration: 250, delay: 100, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    // Next waiting notification, or back to the island
    _finishToast() {
        this._toastCurrent = null;
        this._toastClick = null;
        const next = this._toastQueue.shift();
        if (next) {
            this._showToast(...next, true);
            return;
        }
        this._toastActive = false;
        this._expanded = false;
        this._refresh();
    }

    _dismissToast() {
        if (!this._toastActive)
            return;
        if (this._toastId) {
            GLib.source_remove(this._toastId);
            this._toastId = 0;
        }
        this._finishToast();
    }

    // Small persistent indicator (screen recording, download progress); null removes it
    setIndicator(key, opts) {
        let chip = this._indicators.get(key);
        if (!opts) {
            if (chip) {
                this._actions.delete(chip);
                chip.destroy();
                this._indicators.delete(key);
                this._refresh();
            }
            return;
        }
        const added = !chip;
        if (added) {
            chip = new St.Bin({style_class: 'di-chip', reactive: !!opts.onClick, track_hover: !!opts.onClick});
            chip.set_child(new St.BoxLayout({style_class: 'di-chip-box'}));
            chip.child.add_child(new St.Icon({style_class: 'di-chip-icon'}));
            chip.child.add_child(new St.Label({style_class: 'di-chip-label', y_align: Clutter.ActorAlign.CENTER}));
            if (opts.onClick)
                this._actions.set(chip, opts.onClick);
            this._indicatorBox.add_child(chip);
            this._indicators.set(key, chip);
        }
        const [icon, label] = chip.child.get_children();
        icon.gicon = toGicon(opts.icon);
        icon.style = opts.color ? `color: ${opts.color};` : null;
        label.text = opts.text ?? '';
        label.visible = !!opts.text;
        if (added)
            this._refresh();
    }

    _canExpand() {
        return this._hasMusic || (this._toastActive && !!this._toastBody.text);
    }

    // Longest title the island may show, capped to a share of the screen so it never gets absurdly wide
    _textWidth() {
        const monitor = Main.layoutManager.primaryMonitor;
        return Math.min(this._settings.get_int('text-width'), Math.round((monitor?.width ?? 1920) * 0.4));
    }

    // Shows/hides each part for the current state, springing the island to its new size
    _refresh() {
        const hasIndicators = this._indicators.size > 0;
        // "Nothing to show" (never in notch mode: there the island simply hides)
        const idle = !this._hasMusic && !hasIndicators && !this._toastActive &&
            this._settings.get_boolean('show-idle') && !this._isNotch();
        this._idleShown = idle;
        // The floating island steps aside for fullscreen video and games
        const covered = !this._slot && this._settings.get_boolean('hide-fullscreen') &&
            !!Main.layoutManager.primaryMonitor?.inFullscreen;
        this._trackLength = this._lengthOf(this._player);
        this._morph(() => {
            const music = this._hasMusic && !this._toastActive;
            const hasToastBody = this._toastActive && !!this._toastBody.text;
            const expanded = (music || hasToastBody) && this._expanded;
            const notch = this._isNotch() && !expanded;
            this._art.visible = music && (expanded || this._settings.get_boolean('art-compact'));
            this._text.visible = music && !notch;
            this._notch.visible = notch;
            this._artist.visible = music && expanded;
            this._source.visible = music && expanded && !!this._sourceLabel.text;
            this._progress.visible = music && expanded && this._trackLength > 0;
            this._dots.visible = music && expanded && this._entries.length > 1;
            this._controls.visible = music && expanded;
            this._eq.visible = music && !expanded;
            this._idleBox.visible = idle;
            this._indicatorBox.visible = !this._toastActive && hasIndicators;
            this._toastBox.visible = this._toastActive;
            this._toastBody.visible = hasToastBody && expanded;
            this._toastText.style = expanded ? 'max-width: 360px;' : `max-width: ${this._textWidth()}px;`;
        });
        this._setShown((this._hasMusic || hasIndicators || this._toastActive || idle) && !covered);
        this._fitSlot();
        this._syncProgress();
    }

    _setShown(shown) {
        if (shown === this._shown)
            return;
        this._shown = shown;
        if (shown) {
            this.show();
            this.set({opacity: 0, scale_x: 0.5, scale_y: 0.5});
            this.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 500, mode: Clutter.AnimationMode.EASE_OUT_BACK});
        } else {
            this.ease({
                opacity: 0,
                scale_x: 0.5,
                scale_y: 0.5,
                duration: 220,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => this.hide(),
            });
        }
    }

    _onHover() {
        if (!this.hover)
            this._endDrag(true);
        // Small hover intent delay so passing the mouse over the island doesn't make it jump
        if (this._hoverId)
            GLib.source_remove(this._hoverId);
        this._hoverId = 0;
        const dateMenu = Main.panel.statusArea.dateMenu;
        // Open calendar collapses the island so it doesn't sit under the menu
        const hover = this._isNotch()
            ? (this.hover || dateMenu.hover) && !dateMenu.menu.isOpen
            : this.hover;
        // In click mode hovering only closes the details (when the pointer leaves)
        if (hover && this._settings.get_string('expand-on') === 'click')
            return;
        this._hoverId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, hover ? 90 : 220, () => {
            this._hoverId = 0;
            this._setExpanded(hover);
            return GLib.SOURCE_REMOVE;
        });
    }

    _setExpanded(expanded) {
        if (expanded === this._expanded || (expanded && !this._canExpand()))
            return;
        this._expanded = expanded;
        this._refresh();
        if (!this._hasMusic || this._toastActive)
            return;
        // Newly revealed content fades in once the island has started growing
        for (const actor of expanded ? [this._source, this._artist, this._progress, this._dots, this._controls] : [this._eq]) {
            actor.opacity = 0;
            actor.ease({opacity: 255, duration: 250, delay: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
    }

    // Applies a layout change, then springs size, corners, padding and cover to the new state.
    // Animated per frame and rounded to whole pixels so text and icons stay sharp while moving.
    _morph(change) {
        const [fromWidth, fromHeight] = this.get_size();
        const from = this._geometry;
        const fromLayout = this._layout;
        this._timeline?.stop();
        this._timeline = null;

        this.set_size(-1, -1);
        change();
        // this._layout = this._expanded && this._hasMusic && !this._toastActive ? this._expandedGeometry() : this._compact();
        const canExpand = this._hasMusic || (this._toastActive && !!this._toastBody.text);
        this._layout = this._expanded && canExpand ? this._expandedGeometry() : this._compact();
        const to = this._layout;
        this._applyGeometry(to);
        const [, toWidth] = this.get_preferred_width(-1);
        if (!to.expanded)
            this._restWidth = toWidth;
        if (!this._shown || !fromWidth)
            return;

        const [, toHeight] = this.get_preferred_height(toWidth);
        if (toWidth === fromWidth && toHeight === fromHeight && to === fromLayout)
            return;
        this._applyGeometry(from, fromWidth, fromHeight);

        const timeline = new Clutter.Timeline({actor: this, duration: 650});
        timeline.connect('new-frame', () => {
            const p = spring(timeline.get_elapsed_time() / 1000);
            this._applyGeometry({
                radius: lerp(from.radius, to.radius, p),
                topRadius: lerp(from.topRadius ?? from.radius, to.topRadius ?? to.radius, p),
                padding: from.padding.map((v, i) => lerp(v, to.padding[i], p)),
                spacing: lerp(from.spacing, to.spacing, p),
                artSize: lerp(from.artSize, to.artSize, p),
                artRadius: lerp(from.artRadius, to.artRadius, p),
            }, lerp(fromWidth, toWidth, p), lerp(fromHeight, toHeight, p));
        });
        timeline.connect('stopped', (t, finished) => {
            if (!finished)
                return;
            this._applyGeometry(to);
            this.set_size(-1, -1);
            this._timeline = null;
        });
        this._timeline = timeline;
        timeline.start();
    }

    _applyGeometry(geometry, width, height) {
        this._geometry = geometry;
        const px = v => `${Math.max(0, Math.round(v))}px`;
        const top = px(geometry.topRadius ?? geometry.radius);
        const bottom = px(geometry.radius);
        // Width 0 = size to content, below 0 is handled by the layouts; music layouts only, toasts keep their own size
        // Music keeps a minimum width; the details view has its own so switching tracks/players doesn't resize it
        const music = this._hasMusic && !this._toastActive;
        const minWidth = !music ? 0 : geometry.expanded ? this._settings.get_int('expanded-width') : this._settings.get_int('width');
        this._text.style = `max-width: ${this._textWidth()}px;`;
        // Collapsed, every state (music, notification, charger, idle, indicators) is as tall as the cover,
        // so the island only ever changes width. Only the details view grows taller.
        const row = geometry.expanded ? 0 : Math.round(geometry.artSize);
        this._toastBox.style = `min-height: ${row}px;`;
        this._indicatorBox.style = `min-height: ${row}px;`;
        this._idleBox.style = `min-height: ${row}px;`;
        this.style = `border-radius: ${top} ${top} ${bottom} ${bottom}; padding: ${geometry.padding.map(px).join(' ')};` +
            ` spacing: ${px(geometry.spacing)};` + (minWidth > 0 ? ` min-width: ${minWidth}px;` : '');
        const artSize = Math.round(geometry.artSize);
        this._art.set_size(artSize, artSize);
        const border = ART_BORDER[this._settings.get_string('art-border')]?.(this._settings);
        this._art.style = `${this._artBackground} border-radius: ${px(geometry.artRadius)};` + (border ? ` border: ${border};` : '');
        if (width !== undefined)
            this.set_size(Math.round(width), Math.round(height));
    }

    // dir 0: new track slides up. dir ±1: player switch, content slides sideways
    _swapTrack(player, dir = 0) {
        const apply = () => this._morph(() => {
            this._title.text = player.trackTitle;
            this._artist.text = player.trackArtists.join(', ');
            this._setArt(player.trackCoverUrl);
        });
        if (!this._shown || !this._text.visible) {
            this._text.translation_x = 0;
            this._art.translation_x = 0;
            apply();
            return;
        }

        const shift = dir * 28;
        this._text.ease({
            opacity: 0,
            ...(dir ? {translation_x: -shift} : {translation_y: -8}),
            duration: 160,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                apply();
                if (dir)
                    this._text.translation_x = shift;
                else
                    this._text.translation_y = 8;
                this._text.ease({opacity: 255, translation_x: 0, translation_y: 0, duration: 380, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            },
        });
        this._art.ease({
            scale_x: 0.6,
            scale_y: 0.6,
            opacity: 0,
            translation_x: -shift,
            duration: 160,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                this._art.translation_x = shift;
                this._art.ease({
                    scale_x: 1,
                    scale_y: 1,
                    opacity: 255,
                    translation_x: 0,
                    duration: 500,
                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                });
            },
        });
    }

    _setArt(url) {
        if (!url.startsWith('http')) {
            this._setArtBackground(url.startsWith('file://') ? url : null);
            return;
        }
        // St can't load remote images, so https covers (Spotify) are downloaded to a cache first
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'dynamic-island']);
        GLib.mkdir_with_parents(dir, 0o755);
        const dest = Gio.File.new_for_path(`${dir}/${GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, url, -1)}`);
        if (dest.query_exists(null)) {
            this._setArtBackground(dest.get_uri());
            return;
        }
        Gio.File.new_for_uri(url).copy_async(dest, Gio.FileCopyFlags.OVERWRITE, GLib.PRIORITY_DEFAULT,
            this._artCancellable, null, (file, res) => {
                try {
                    file.copy_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`dynamic-island: cover download failed: ${e.message}`);
                    return;
                }
                this._setArtBackground(dest.get_uri());
            });
    }

    _setArtBackground(uri) {
        this._artBackground = uri ? `background-image: url("${uri}");` : '';
        this._applyGeometry(this._geometry);
    }

    _eqWidth() {
        return EQ_WIDTH[this._settings.get_string('eq-style')] ?? EQ_WIDTH.bars;
    }

    _setEqStyle() {
        this._eq.width = this._eqWidth();
        this._refresh();
    }

    _tickEq() {
        const playing = this._player?.status === 'Playing';
        this._targets = this._targets.map(() => playing ? 0.15 + Math.random() * 0.85 : 0);
        return GLib.SOURCE_CONTINUE;
    }

    // Eases levels toward their targets each frame; skips repaints once a paused visualizer has settled
    _stepEq(dt) {
        if (!this._eq.visible)
            return;
        const playing = this._player?.status === 'Playing';
        const ease = 1 - Math.exp(-dt * 10);
        let moving = playing;
        this._levels = this._levels.map((level, i) => {
            const next = level + (this._targets[i] - level) * ease;
            moving ||= Math.abs(next - level) > 0.001;
            return next;
        });
        if (playing)
            this._phase += dt * 5;
        if (moving)
            this._eq.queue_repaint();
    }

    // Level at x (0..1) between the sample points, cosine-smoothed
    _levelAt(x) {
        const t = x * (EQ_LEVELS - 1), i = Math.min(Math.floor(t), EQ_LEVELS - 2);
        const f = (1 - Math.cos((t - i) * Math.PI)) / 2;
        return lerp(this._levels[i], this._levels[i + 1], f);
    }

    _drawEq(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const [top, bottom] = this._accent;
        const gradient = new Cairo.LinearGradient(0, 0, 0, h);
        gradient.addColorStopRGB(0, ...top);
        gradient.addColorStopRGB(1, ...bottom);
        cr.setSource(gradient);
        const levels = this._levels;
        const taper = x => Math.sin(Math.PI * x);

        switch (this._settings.get_string('eq-style')) {
        case 'spectrum':
            // Thin bars from the bottom, bass side a bit taller
            levels.forEach((level, i) => {
                const bh = 2 + level * (h - 2) * (1 - i * 0.06);
                roundedRect(cr, i * 4, h - bh, 2, bh);
            });
            cr.fill();
            break;
        case 'segments':
            // LED meter: 4 columns of up to 5 blocks
            for (let i = 0; i < 4; i++) {
                const lit = Math.max(1, Math.ceil(levels[i * 2] * 5));
                for (let j = 0; j < lit; j++)
                    roundedRect(cr, i * 6.33, h - j * 3.6 - 2.8, 4, 2.8);
            }
            cr.fill();
            break;
        case 'solid':
            cr.moveTo(0, h);
            for (let x = 0; x <= w; x++)
                cr.lineTo(x, h - 1 - this._levelAt(x / w) * (h - 1) * Math.sqrt(taper(x / w)));
            cr.lineTo(w, h);
            cr.fill();
            break;
        case 'wave': {
            const amp = levels.reduce((a, b) => a + b) / EQ_LEVELS * (h / 2 - 1.5);
            cr.setLineWidth(2);
            cr.setLineCap(Cairo.LineCap.ROUND);
            for (let x = 1; x < w; x++)
                cr.lineTo(x, h / 2 + amp * Math.sin(x / w * 3 * Math.PI + this._phase) * taper(x / w));
            cr.stroke();
            break;
        }
        case 'ribbon': {
            // Band mirrored around the middle, rippling as it plays
            const half = x => (0.75 + this._levelAt(x) * (h / 2 - 1)) * taper(x) *
                (0.75 + 0.25 * Math.sin(x * 2 * Math.PI + this._phase));
            for (let x = 0; x <= w; x++)
                cr.lineTo(x, h / 2 - half(x / w));
            for (let x = w; x >= 0; x--)
                cr.lineTo(x, h / 2 + half(x / w));
            cr.fill();
            break;
        }
        default:
            for (let i = 0; i < 4; i++) {
                const bh = 3 + levels[i * 2] * (h - 3);
                roundedRect(cr, i * 6, (h - bh) / 2, 3, bh);
            }
            cr.fill();
        }
        cr.$dispose();
    }

    _reposition() {
        if (this._isNotch()) {
            // Line the gap (or the whole expanded island) up with the clock
            const clock = Main.panel.statusArea.dateMenu.container;
            const anchor = this._notch.visible ? this._notch.x + this._notch.width / 2 : this.width / 2;
            this.set_position(Math.round(clock.x + clock.width / 2 - this._slot.x - anchor),
                Math.max(0, Math.round((Main.panel.height - this.height) / 2)));
            return;
        }
        if (this._slot) {
            const grow = PANEL_SLOTS[this._position][2];
            this.set_position(Math.round((this._slot.width - this.width) * grow),
                Math.max(0, Math.round((Main.panel.height - this.height) / 2)));
            return;
        }
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const [vertical, horizontal] = this._settings.get_string('position').split('-');
        const margin = this._settings.get_int('margin');
        let x = monitor.x + Math.floor((monitor.width - this.width) / 2);
        if (horizontal === 'left')
            x = monitor.x + margin;
        else if (horizontal === 'right')
            x = monitor.x + monitor.width - this.width - margin;
        const y = vertical === 'top'
            ? monitor.y + margin
            : monitor.y + monitor.height - this.height - margin;
        this.set_position(x, y);
    }
});
