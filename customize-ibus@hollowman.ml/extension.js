// -*- mode: js2; indent-tabs-mode: nil; js2-basic-offset: 4 -*-
// vim:fdm=syntax
// by hollowman6@github tuberry@github

'use strict';

/* Imports */
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import IBus from 'gi://IBus';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {
    Extension,
    gettext as _,
} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';
import {loadInterfaceXML} from 'resource:///org/gnome/shell/misc/fileUtils.js';
const System = {
    LIGHT: 'night-light-enabled',
    PROPERTY: 'g-properties-changed',
    BUS_NAME: 'org.gnome.SettingsDaemon.Color',
    OBJECT_PATH: '/org/gnome/SettingsDaemon/Color',
};
const ColorInterface = loadInterfaceXML(System.BUS_NAME);
const ColorProxy = Gio.DBusProxy.makeProxyWrapper(ColorInterface);

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as keyboard from 'resource:///org/gnome/shell/ui/status/keyboard.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
const InputSourcePopup = keyboard.InputSourcePopup;
import * as IBusManagerImported from 'resource:///org/gnome/shell/misc/ibusManager.js';

let Me = null;
let InputSourceManager = null;
let IBusManager = null;
let CandidatePopup = null;
let CandidateArea = null;
let CandidateDummyCursor = null;
let gsettings = null;

import {Fields} from './fields.js';
const IBUS_SYSTEMD_SERVICE = 'org.freedesktop.IBus.session.GNOME.service';
const UNKNOWN = {ON: 0, OFF: 1, DEFAULT: 2};
const ASCIIMODES = ['en', 'A', '英'];
const INDICATORANI = ['NONE', 'SLIDE', 'FADE', 'FULL'];
const INPUTMODE = 'InputMode';
const BGMODES = ['Centered', 'Repeated', 'Zoom'];
const BGREPEATMODES = ['no-repeat', 'repeat'];
const BGMODESACTIONS = {
    Centered: 'auto',
    Repeated: 'contain',
    Zoom: 'cover',
};

const PRIMARY_BUTTON = Clutter.BUTTON_PRIMARY;
const SECONDARY_BUTTON = Clutter.BUTTON_SECONDARY;

let IgnoreModes = [];
let IBusSettings = null;
let ngsettings = null;
let opacityStyle = '';
let fontStyle = '';

function _setGlobalCursor(cursorName) {
    if (
        global.stage &&
        typeof global.stage.set_cursor_type === 'function' &&
        Clutter.CursorType?.[cursorName] !== undefined
    ) {
        global.stage.set_cursor_type(Clutter.CursorType[cursorName]);
        return;
    }
    if (
        global.display &&
        typeof global.display.set_cursor === 'function' &&
        Meta.Cursor?.[cursorName] !== undefined
    ) {
        global.display.set_cursor(Meta.Cursor[cursorName]);
    }
}

function _eventHasButton(event, buttonNum) {
    return event?.get_button?.() === buttonNum;
}

function _getInputSourceIndicator() {
    return Main.panel?.statusArea?.keyboard ?? null;
}

function _activateInputMode() {
    if (IBusManager?._panelService)
        IBusManager.activateProperty(INPUTMODE, IBus.PropState.CHECKED);
}

function _getCurrentInputSource(indicator) {
    if (indicator?._getCurrentSource) return indicator._getCurrentSource();
    const km = InputSourceManager?.keyboardManager;
    return km?.isExternal?.() ? km : InputSourceManager?.currentSource;
}

function _getCurrentInputSourceInfo() {
    const indicator = _getInputSourceIndicator();
    const source = _getCurrentInputSource(indicator);
    if (!source) return {key: '', label: ''};
    const index = indicator?._calculateSourceIndicatorIndex
        ? indicator._calculateSourceIndicatorIndex(source)
        : source.index;
    const label =
        indicator?._indicatorLabels?.[index]?.get_text?.() ||
        source.shortName ||
        '';
    const key = `${source.type ?? 'external'}:${source.id ?? 'external'}`;
    return {key, label};
}

function _getCurrentInputLabel() {
    return _getCurrentInputSourceInfo().label;
}

function _getArrowFlipOffsetY(actor) {
    const themeNode = actor.get_theme_node();
    const gap = themeNode.get_length('-boxpointer-gap');
    const padding = themeNode.get_length('-arrow-rise');
    const [, , , natHeight] = actor.get_preferred_size();
    const sourceTopLeftY = actor._sourceExtents
        ? actor._sourceExtents.get_top_left().y
        : 0;
    const sourceBottomRightY = actor._sourceExtents
        ? actor._sourceExtents.get_bottom_right().y
        : 0;
    const delta =
        natHeight + 2 * gap - sourceTopLeftY + sourceBottomRightY + padding;
    if (actor._arrowSide === St.Side.TOP) return delta;
    if (actor._arrowSide === St.Side.BOTTOM) return -delta;
    return 0;
}

/* General */
// Candidates orientation
const IBusOrientation = GObject.registerClass(
    {
        Properties: {
            orientation: GObject.param_spec_uint(
                'orientation',
                'orientation',
                'orientation',
                0,
                1,
                1,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusOrientation extends GObject.Object {
        constructor() {
            super();
            this._originalSetOrientation =
                CandidateArea.setOrientation.bind(CandidateArea);
            CandidateArea.setOrientation = () => {};
            gsettings.bind(
                Fields.ORIENTATION,
                this,
                'orientation',
                Gio.SettingsBindFlags.GET
            );
            this._orienChangeID = IBusSettings.connect(
                `changed::lookup-table-orientation`,
                () => {
                    let value = IBusSettings.get_int(
                        'lookup-table-orientation'
                    );
                    gsettings.set_uint(Fields.ORIENTATION, 1 - value);
                }
            );
        }

        set orientation(orientation) {
            this._originalSetOrientation(
                orientation
                    ? IBus.Orientation.HORIZONTAL
                    : IBus.Orientation.VERTICAL
            );
            IBusSettings.set_int('lookup-table-orientation', 1 - orientation);
        }

        destroy() {
            CandidateArea.setOrientation = this._originalSetOrientation;
            if (this._orienChangeID)
                (IBusSettings.disconnect(this._orienChangeID),
                    (this._orienChangeID = 0));
        }
    }
);

// Candidates popup animation
const IBusAnimation = GObject.registerClass(
    {
        Properties: {
            animation: GObject.param_spec_uint(
                'animation',
                'animation',
                'animation',
                0,
                3,
                3,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusAnimation extends GObject.Object {
        constructor() {
            super();
            this._openOrig = CandidatePopup.open;
            gsettings.bind(
                Fields.CANDANIMATION,
                this,
                'animation',
                Gio.SettingsBindFlags.GET
            );
        }

        set animation(animation) {
            const openOrig = this._openOrig;
            if (INDICATORANI[animation] === 'NONE') this.destroy();
            else if (INDICATORANI[animation] === 'FADE')
                CandidatePopup.open = () => {
                    openOrig.call(
                        CandidatePopup,
                        BoxPointer.PopupAnimation.FADE
                    );
                };
            else if (INDICATORANI[animation] === 'SLIDE')
                CandidatePopup.open = () => {
                    openOrig.call(
                        CandidatePopup,
                        BoxPointer.PopupAnimation.SLIDE
                    );
                };
            else if (INDICATORANI[animation] === 'FULL')
                CandidatePopup.open = () => {
                    openOrig.call(
                        CandidatePopup,
                        BoxPointer.PopupAnimation.FULL
                    );
                };
        }

        destroy() {
            if (this._openOrig) CandidatePopup.open = this._openOrig;
        }
    }
);

// Candidate box right click
const IBusClickSwitch = GObject.registerClass(
    {
        Properties: {
            switchfunction: GObject.param_spec_uint(
                'switchfunction',
                'switchfunction',
                'switchfunction',
                0,
                1,
                0,
                GObject.ParamFlags.READWRITE
            ),
        },
    },
    class _IBusClickSwitch extends GObject.Object {
        constructor() {
            super();
            gsettings.bind(
                Fields.CANDRIGHTFUNC,
                this,
                'switchfunction',
                Gio.SettingsBindFlags.GET
            );
            CandidatePopup.reactive = true;
            let seat = global.stage.context.get_backend().get_default_seat();
            this._virtualDevice = seat.create_virtual_device(
                Clutter.InputDeviceType.KEYBOARD_DEVICE
            );

            this._mouseCandidateEnterID = CandidateArea.connect(
                'enter-event',
                () => {
                    this._mouseInCandidate = true;
                }
            );
            this._mouseCandidateLeaveID = CandidateArea.connect(
                'leave-event',
                () => {
                    this._mouseInCandidate = false;
                }
            );
            this._buttonPressID = CandidatePopup.connect(
                'button-press-event',
                (actor, event) => {
                    if (_eventHasButton(event, SECONDARY_BUTTON)) {
                        let shouldPressReturn =
                            !this._mouseInCandidate || !this._clickSwitch;
                        if (shouldPressReturn) {
                            this._virtualDevice.notify_keyval(
                                Clutter.get_current_event_time() * 1000,
                                Clutter.KEY_Return,
                                Clutter.KeyState.PRESSED
                            );
                            this._virtualDevice.notify_keyval(
                                Clutter.get_current_event_time() * 1000,
                                Clutter.KEY_Return,
                                Clutter.KeyState.RELEASED
                            );
                        }
                        this._delayAfterPress = GLib.timeout_add(
                            GLib.PRIORITY_DEFAULT,
                            10,
                            () => {
                                if (shouldPressReturn)
                                    CandidatePopup.close(
                                        BoxPointer.PopupAnimation.NONE
                                    );
                                if (this._clickSwitch) {
                                    _activateInputMode();
                                } else {
                                    const menu =
                                        _getInputSourceIndicator()?.menu;
                                    const fadeOnly = Boolean(
                                        Main.panel.menuManager?.activeMenu
                                    );
                                    if (menu?._getPopupAnimationFromParams)
                                        menu.open({fadeOnly});
                                    else
                                        menu?.open(
                                            fadeOnly
                                                ? BoxPointer.PopupAnimation.FADE
                                                : BoxPointer.PopupAnimation.FULL
                                        );
                                    if (
                                        Main.panel.menuManager
                                            ?.ignoreRelease instanceof Function
                                    ) {
                                        Main.panel.menuManager.ignoreRelease();
                                    }
                                }
                                this._delayAfterPress = null;
                                return GLib.SOURCE_REMOVE;
                            }
                        );
                    }
                }
            );
        }

        set switchfunction(switchfunction) {
            this._clickSwitch = switchfunction === 0 ? false : true;
        }

        destroy() {
            if (this._buttonPressID)
                (CandidatePopup.disconnect(this._buttonPressID),
                    (this._buttonPressID = 0));
            if (this._mouseCandidateEnterID)
                (CandidateArea.disconnect(this._mouseCandidateEnterID),
                    (this._mouseCandidateEnterID = 0));
            if (this._mouseCandidateLeaveID)
                (CandidateArea.disconnect(this._mouseCandidateLeaveID),
                    (this._mouseCandidateLeaveID = 0));
            if (this._delayAfterPress) {
                GLib.source_remove(this._delayAfterPress);
                this._delayAfterPress = null;
            }
            if (this._virtualDevice) {
                // Make sure any buttons pressed by the virtual device are released
                // immediately instead of waiting for the next GC cycle
                this._virtualDevice.run_dispose();
            }
            delete this.candidateBoxesID;
        }
    }
);

// Candidates scroll
const IBusScroll = GObject.registerClass(
    {
        Properties: {
            scrollmode: GObject.param_spec_uint(
                'scrollmode',
                'scrollmode',
                'scroll mode',
                0,
                1,
                1,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusScroll extends GObject.Object {
        constructor() {
            super();

            gsettings.bind(
                Fields.SCROLLMODE,
                this,
                'scrollmode',
                Gio.SettingsBindFlags.GET
            );
        }

        set scrollmode(scrollmode) {
            if (scrollmode) this.destroy();
            else this.scroll_page();
        }

        // GNOME Shell 51 moved candidate scrolling from a ::scroll-event class
        // closure to a Clutter.ScrollController action, which consumes the
        // event before the signal is emitted. Detect it on the actor itself so
        // the same code keeps working on older shells.
        _getBuiltinScrollController() {
            if (!Clutter.ScrollController) return null;
            return (
                CandidateArea.get_actions().find(
                    action => action instanceof Clutter.ScrollController
                ) ?? null
            );
        }

        scroll_page() {
            if (this._scrollID || this._scrollController) return;

            const builtin = this._getBuiltinScrollController();
            if (builtin) {
                this._builtinScrollController = builtin;
                builtin.enabled = false;
                this._scrollController = new Clutter.ScrollController({
                    flags:
                        Clutter.ScrollControllerFlags.DISCRETE |
                        Clutter.ScrollControllerFlags.SCROLL_VERTICAL,
                });
                this._scrollControllerID = this._scrollController.connect(
                    'scroll',
                    (_controller, _sprite, _source, _dx, dy) => {
                        if (dy < 0) CandidateArea.emit('previous-page');
                        else if (dy > 0) CandidateArea.emit('next-page');
                    }
                );
                CandidateArea.add_action(this._scrollController);
                return;
            }

            // GNOME Shell <= 50: the built-in handler is a ::scroll-event class
            // closure that runs after ours, so undo the cursor move it makes.
            this._scrollID = CandidateArea.connect(
                'scroll-event',
                (actor, scrollEvent) => {
                    switch (scrollEvent.get_scroll_direction()) {
                        case Clutter.ScrollDirection.UP:
                            CandidateArea.emit('previous-page');
                            CandidateArea.emit('cursor-down');
                            break;
                        case Clutter.ScrollDirection.DOWN:
                            CandidateArea.emit('next-page');
                            CandidateArea.emit('cursor-up');
                            break;
                    }
                }
            );
        }

        destroy() {
            if (this._scrollController) {
                if (this._scrollControllerID) {
                    this._scrollController.disconnect(this._scrollControllerID);
                    this._scrollControllerID = 0;
                }
                CandidateArea.remove_action(this._scrollController);
                this._scrollController = null;
            }
            if (this._builtinScrollController)
                ((this._builtinScrollController.enabled = true),
                    (this._builtinScrollController = null));
            if (this._scrollID)
                (CandidateArea.disconnect(this._scrollID),
                    (this._scrollID = 0));
        }
    }
);

// Fix Candidate box
const IBusNotFollowCaret = GObject.registerClass(
    {
        Properties: {
            position: GObject.param_spec_uint(
                'position',
                'position',
                'position',
                0,
                8,
                0,
                GObject.ParamFlags.READWRITE
            ),
            remember: GObject.param_spec_uint(
                'remember',
                'remember',
                'remember',
                0,
                1,
                1,
                GObject.ParamFlags.READWRITE
            ),
        },
    },
    class _IBusNotFollowCaret extends GObject.Object {
        constructor() {
            super();
            this._setDummyCursorGeometryOrig =
                IBusManager._candidatePopup._setDummyCursorGeometry;
            IBusManager._candidatePopup._setDummyCursorGeometry = (
                x,
                y,
                w,
                h
            ) => {
                CandidateDummyCursor.set_size(Math.round(w), Math.round(h));
                if (CandidatePopup.visible)
                    CandidatePopup.setPosition(CandidateDummyCursor, 0);
            };
            gsettings.bind(
                Fields.CANDSTILLPOS,
                this,
                'position',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.REMCANDPOS,
                this,
                'remember',
                Gio.SettingsBindFlags.GET
            );
        }

        set position(position) {
            this._position = position;
            this.update_pos();
        }

        set remember(remember) {
            this._remember = remember;
            this.update_pos();
        }

        update_pos() {
            let x = 0,
                y = 0,
                successGetRem = false;
            if (this._remember && !this._hasSetRember) {
                let state = new Map(
                    Object.entries(
                        gsettings.get_value(Fields.CANDBOXPOS).deep_unpack()
                    )
                );
                if (state.has('x') && state.has('y')) {
                    x = state.get('x');
                    y = state.get('y');
                    successGetRem = true;
                }
            }
            if (!successGetRem) {
                switch (this._position) {
                    case 1:
                        x = global.screen_width / 30;
                        y = global.screen_height / 3;
                        break;
                    case 2:
                        x = global.screen_width / 30;
                        y = global.screen_height / 30;
                        break;
                    case 3:
                        x = global.screen_width / 3;
                        y = global.screen_height / 30;
                        break;
                    case 4:
                        x = (global.screen_width / 3) * 2;
                        y = global.screen_height / 30;
                        break;
                    case 5:
                        x = (global.screen_width / 3) * 2;
                        y = global.screen_height / 3;
                        break;
                    case 6:
                        x = (global.screen_width / 3) * 2;
                        y = (global.screen_height / 3) * 2;
                        break;
                    case 7:
                        x = global.screen_width / 3;
                        y = (global.screen_height / 3) * 2;
                        break;
                    case 8:
                        x = global.screen_width / 30;
                        y = (global.screen_height / 3) * 2;
                        break;
                    case 0:
                    default:
                        x = global.screen_width / 3;
                        y = global.screen_height / 3;
                }
            }
            CandidateDummyCursor.set_position(Math.round(x), Math.round(y));
            if (CandidatePopup.visible)
                CandidatePopup.setPosition(CandidateDummyCursor, 0);
            if (this._remember) this._hasSetRember = true;
        }

        destroy() {
            if (this._setDummyCursorGeometryOrig)
                IBusManager._candidatePopup._setDummyCursorGeometry =
                    this._setDummyCursorGeometryOrig;
        }
    }
);

// Use custom font
const IBusFontSetting = GObject.registerClass(
    {
        Properties: {
            fontname: GObject.param_spec_string(
                'fontname',
                'fontname',
                'font name',
                'Sans 16',
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusFontSetting extends GObject.Object {
        constructor() {
            super();
            gsettings.bind(
                Fields.CUSTOMFONT,
                this,
                'fontname',
                Gio.SettingsBindFlags.GET
            );
            this._fontChangeID = IBusSettings.connect(
                `changed::${Fields.CUSTOMFONT}`,
                () => {
                    let value = IBusSettings.get_string(Fields.CUSTOMFONT);
                    gsettings.set_string(Fields.CUSTOMFONT, value);
                }
            );
        }

        set fontname(fontname) {
            IBusSettings.set_string(Fields.CUSTOMFONT, fontname);
            let scale = 15 / 16; // the fonts-size difference between index and candidate
            let desc = Pango.FontDescription.from_string(fontname);
            let get_weight = () => {
                try {
                    return desc.get_weight();
                } catch (e) {
                    return parseInt(e.message);
                }
            }; // hack for Pango.Weight enumeration exception (eg: 290) in some fonts
            fontStyle =
                'font-weight: %d; font-family: "%s"; font-size: %dpt; font-style: %s;'.format(
                    get_weight(),
                    desc.get_family(),
                    (desc.get_size() / Pango.SCALE) * scale,
                    Object.keys(Pango.Style)[desc.get_style()].toLowerCase()
                );
            CandidatePopup.set_style(fontStyle + opacityStyle);
            CandidateArea._candidateBoxes.forEach(x => {
                x._candidateLabel.set_style(
                    'font-size: %dpt;'.format(desc.get_size() / Pango.SCALE)
                );
                x._indexLabel.set_style(
                    'padding: %dpx 4px 0 0;'.format((1 - scale) * 2)
                );
            });
        }

        destroy() {
            fontStyle = '';
            CandidatePopup.set_style(fontStyle + opacityStyle);
            CandidateArea._candidateBoxes.forEach(x => {
                x._candidateLabel.set_style('');
                x._indexLabel.set_style('');
            });
            if (this._fontChangeID)
                (IBusSettings.disconnect(this._fontChangeID),
                    (this._fontChangeID = 0));
        }
    }
);

// Auto switch ASCII mode
const IBusAutoSwitch = GObject.registerClass(
    {
        Properties: {
            unknown: GObject.param_spec_uint(
                'unknown',
                'unknown',
                'unknown',
                0,
                2,
                0,
                GObject.ParamFlags.READWRITE
            ),
            remember: GObject.param_spec_uint(
                'remember',
                'remember',
                'remember',
                0,
                1,
                1,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusAutoSwitch extends GObject.Object {
        constructor() {
            super();
            this._bindSettings();
            this._tmpWindow = null;
            this.last_null = false;
            this._overviewHiddenID = Main.overview.connect(
                'hidden',
                this._onWindowChanged.bind(this)
            );
            this._overviewShowingID = Main.overview.connect(
                'showing',
                this._onWindowChanged.bind(this)
            );
            this._onWindowChangedID = global.display.connect(
                'notify::focus-window',
                this._onWindowChanged.bind(this)
            );
        }

        get _state() {
            const label = _getCurrentInputLabel();
            return label ? ASCIIMODES.includes(label) : null;
        }

        get _toggle() {
            let win = InputSourceManager._getCurrentWindow();
            if (!win) {
                this.last_null = true;
                return false;
            }
            if (this.last_null) {
                this.last_null = false;
                return false;
            }
            let state = this._state;
            if (state === null) return false;
            let stateConf;
            if (this._remember) {
                let store = this._states.get(this._tmpWindow);
                if (state !== store) this._states.set(this._tmpWindow, state);
                this._tmpWindow = win.wm_class
                    ? win.wm_class.toLowerCase()
                    : 'undefined';
                if (this._tmpWindow === 'undefined') return false;
                if (!this._states.has(this._tmpWindow)) {
                    let unknown =
                        this.unknown === UNKNOWN.DEFAULT
                            ? state
                            : this.unknown === UNKNOWN.ON;
                    this._states.set(this._tmpWindow, unknown);
                }
                stateConf = this._states.get(this._tmpWindow);
            } else {
                stateConf =
                    this.unknown === UNKNOWN.DEFAULT
                        ? state
                        : this.unknown === UNKNOWN.ON;
            }

            return state ^ stateConf;
        }

        set remember(remember) {
            this._remember = remember;
        }

        _onWindowChanged() {
            if (this._toggle) _activateInputMode();
        }

        _bindSettings() {
            gsettings.bind(
                Fields.REMEMBERINPUT,
                this,
                'remember',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.UNKNOWNSTATE,
                this,
                'unknown',
                Gio.SettingsBindFlags.GET
            );
            this._states = new Map(
                Object.entries(
                    gsettings.get_value(Fields.INPUTLIST).deep_unpack()
                )
            );
        }

        destroy() {
            gsettings.set_value(
                Fields.INPUTLIST,
                new GLib.Variant('a{sb}', Object.fromEntries(this._states))
            );
            if (this._onWindowChangedID)
                (global.display.disconnect(this._onWindowChangedID),
                    (this._onWindowChangedID = 0));
            if (this._overviewShowingID)
                (Main.overview.disconnect(this._overviewShowingID),
                    (this._overviewShowingID = 0));
            if (this._overviewHiddenID)
                (Main.overview.disconnect(this._overviewHiddenID),
                    (this._overviewHiddenID = 0));
        }
    }
);

// Candidate box opacity
const IBusOpacity = GObject.registerClass(
    {
        Properties: {
            opacity: GObject.param_spec_uint(
                'opacity',
                'opacity',
                'opacity',
                0,
                255,
                255,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusOpacity extends GObject.Object {
        constructor() {
            super();

            this._area_opacity = CandidateArea.get_opacity();
            this._child_opacity = [];
            let candidate_child = CandidatePopup.bin.get_children();
            for (let i in candidate_child) {
                this._child_opacity.push(candidate_child[i].get_opacity());
            }
            gsettings.bind(
                Fields.CANDOPACITY,
                this,
                'opacity',
                Gio.SettingsBindFlags.GET
            );
        }

        set opacity(opacity) {
            this._opacity = opacity;
            this._update_opacity();
        }

        _update_opacity() {
            if (this._themeContextChangedID)
                (this._themeContext.disconnect(this._themeContextChangedID),
                    (this._themeContextChangedID = 0));

            CandidateArea.set_opacity(this._opacity);
            let candidate_child = CandidatePopup.bin.get_children();
            for (let i in candidate_child)
                candidate_child[i].set_opacity(this._opacity);

            // To get the theme color and modify its opacity
            opacityStyle = '';
            CandidatePopup.set_style(fontStyle + opacityStyle);
            let themeNode = CandidatePopup.get_theme_node();
            let backgroundColor = themeNode.get_color(
                '-arrow-background-color'
            );
            if (backgroundColor.alpha !== 0) {
                opacityStyle =
                    '-arrow-background-color: rgba(%d, %d, %d, %f);'.format(
                        backgroundColor.red,
                        backgroundColor.green,
                        backgroundColor.blue,
                        this._opacity / 255
                    );
            }
            CandidatePopup.set_style(fontStyle + opacityStyle);
            this._themeContext = St.ThemeContext.get_for_stage(global.stage);
            this._themeContextChangedID = this._themeContext.connect(
                'changed',
                this._update_opacity.bind(this)
            );
        }

        destroy() {
            if (this._area_opacity)
                CandidateArea.set_opacity(this._area_opacity);
            if (this._child_opacity) {
                let candidate_child = CandidatePopup.bin.get_children();
                for (let i in candidate_child)
                    candidate_child[i].set_opacity(this._child_opacity[i]);
            }

            if (this._themeContextChangedID)
                (this._themeContext.disconnect(this._themeContextChangedID),
                    (this._themeContextChangedID = 0));
            opacityStyle = '';
            CandidatePopup.set_style(fontStyle + opacityStyle);
        }
    }
);

// Fix IME List order
const IBusFixIMEList = GObject.registerClass(
    class _IBusFixIMEList extends GObject.Object {
        constructor() {
            super();
            // Solution Provided by
            // https://github.com/AlynxZhou/gnome-shell-extension-fixed-ime-list/blob/master/extension.js

            // A dirty hack to stop updating the annoying MRU IME list.
            InputSourceManager._currentInputSourceChangedOrig =
                InputSourceManager._currentInputSourceChanged;
            InputSourceManager._currentInputSourceChanged = function (
                newSource
            ) {
                let oldSource;
                [oldSource, this._currentSource] = [
                    this._currentSource,
                    newSource,
                ];

                this.emit('current-source-changed', oldSource);
                this._changePerWindowSource();
            };

            // I don't know why they use hard coded 0 or last
            // when they have `_selectedIndex` here!
            // Maybe they never consider to use it as a initial parameter.
            // Anyway this is another dirty hack to let InputSourcePopup init
            // with `selectedIndex`.
            // Actually this is inherited from SwitcherPopup,
            // but I don't want to change other parts' behavior.
            InputSourcePopup.prototype._initialSelectionOrig =
                InputSourcePopup.prototype._initialSelection;
            InputSourcePopup.prototype._initialSelection = function (
                backward,
                _binding
            ) {
                if (backward) {
                    this._select(this._previous());
                } else if (this._items.length === 1) {
                    this._select(0);
                } else {
                    this._select(this._next());
                }
            };

            // A dirty hack to let InputSourcePopup starts from current source
            // instead of 0.
            InputSourceManager._switchInputSourceOrig =
                InputSourceManager._switchInputSource;
            InputSourceManager._switchInputSource = function (
                display,
                window,
                event,
                binding
            ) {
                if (this._mruSources.length < 2) {
                    return;
                }

                // HACK: Fall back on simple input source switching since we
                // can't show a popup switcher while a GrabHelper grab is in
                // effect without considerable work to consolidate the usage
                // of pushModal/popModal and grabHelper. See
                // https://bugzilla.gnome.org/show_bug.cgi?id=695143 .
                if (Main.actionMode === Shell.ActionMode.POPUP) {
                    // _modifiersSwitcher() always starts from current source,
                    // so we don't hook it.
                    this._modifiersSwitcher();
                    return;
                }

                this._switcherPopup = new InputSourcePopup(
                    this._mruSources,
                    this._keybindingAction,
                    this._keybindingActionBackward
                );
                this._switcherPopup.connect('destroy', () => {
                    this._switcherPopup = null;
                });
                // By default InputSourcePopup starts at 0, this is ok for MRU.
                // But we need to set popup current index to current source.
                // I think it's OK to start from 0 if we don't have current source.
                if (this._currentSource !== null) {
                    this._switcherPopup._selectedIndex =
                        this._mruSources.indexOf(this._currentSource);
                }

                if (
                    !this._switcherPopup.show(
                        binding.is_reversed(),
                        binding.get_name(),
                        binding.get_mask()
                    )
                )
                    this._switcherPopup.fadeAndDestroy();
            };

            // A dirty hack because iBus will set content type with a password entry,
            // which will call reload before unlock and after extension enable
            // so the active source changed before extension enable.
            // We need to restore what we have before locking.
            // TODO: Still some problem, there should be a better way.
            InputSourceManager.reloadOrig = InputSourceManager.reload;
            InputSourceManager.reload = function () {
                this._reloading = true;
                this._keyboardManager.setKeyboardOptions(
                    this._settings.keyboardOptions
                );
                this._inputSourcesChanged();
                // _inputSourcesChanged() will active the first one so we must
                // restore after it.
                if (
                    this.activeSource !== null &&
                    this._currentSource !== this.activeSource
                ) {
                    this.activeSource.activate(true);
                    // We only restore once.
                    this.activeSource = null;
                }
                this._reloading = false;
            };

            // A dirty hack to stop loading MRU IME list from settings.
            // This is needed for restoring the user's sequence in settings when enabling.
            InputSourceManager._updateMruSourcesOrig =
                InputSourceManager._updateMruSources;
            InputSourceManager._updateMruSources = function () {
                let sourcesList = [];
                for (let i in this._inputSources) {
                    sourcesList.push(this._inputSources[i]);
                }

                this._keyboardManager.setUserLayouts(
                    sourcesList.map(x => {
                        return x.xkbId;
                    })
                );

                if (!this._disableIBus && this._mruSourcesBackup) {
                    this._mruSources = this._mruSourcesBackup;
                    this._mruSourcesBackup = null;
                }

                let mruSources = [];
                this._mruSources = mruSources.concat(sourcesList);
            };

            // A dirty hack to stop updating MRU settings.
            // Because we stop updating MRU sources, and I don't want to touch settings.
            InputSourceManager._updateMruSettingsOrig =
                InputSourceManager._updateMruSettings;
            InputSourceManager._updateMruSettings = function () {
                // If IBus is not ready we don't have a full picture of all
                // the available sources, so don't update the setting
                if (!this._ibusReady) {
                    return;
                }

                // If IBus is temporarily disabled, don't update the setting
                if (this._disableIBus) {
                    return;
                }
            };

            // Reloading keybindings is needed because we changed the bound callback.
            Main.wm.removeKeybinding('switch-input-source');
            InputSourceManager._keybindingAction = Main.wm.addKeybinding(
                'switch-input-source',
                new Gio.Settings({
                    schema_id: 'org.gnome.desktop.wm.keybindings',
                }),
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.ALL,
                InputSourceManager._switchInputSource.bind(InputSourceManager)
            );
            Main.wm.removeKeybinding('switch-input-source-backward');
            InputSourceManager._keybindingActionBackward =
                Main.wm.addKeybinding(
                    'switch-input-source-backward',
                    new Gio.Settings({
                        schema_id: 'org.gnome.desktop.wm.keybindings',
                    }),
                    Meta.KeyBindingFlags.IS_REVERSED,
                    Shell.ActionMode.ALL,
                    InputSourceManager._switchInputSource.bind(
                        InputSourceManager
                    )
                );

            // The input source list may already be messed.
            // So we restore it.
            InputSourceManager._mruSources = [];
            InputSourceManager._mruSourcesBackup = null;
            InputSourceManager._updateMruSources();
        }

        destroy() {
            if (
                InputSourceManager._currentInputSourceChangedOrig instanceof
                Function
            ) {
                InputSourceManager._currentInputSourceChanged =
                    InputSourceManager._currentInputSourceChangedOrig;
                InputSourceManager._currentInputSourceChangedOrig = undefined;
            }

            if (
                InputSourcePopup.prototype._initialSelectionOrig instanceof
                Function
            ) {
                InputSourcePopup.prototype._initialSelection =
                    InputSourcePopup.prototype._initialSelectionOrig;
                InputSourcePopup.prototype._initialSelectionOrig = undefined;
            }

            if (InputSourceManager._switchInputSourceOrig instanceof Function) {
                InputSourceManager._switchInputSourceSources =
                    InputSourceManager._switchInputSourceOrig;
                InputSourceManager._switchInputSourceOrig = undefined;
            }

            if (InputSourceManager.reloadOrig instanceof Function) {
                InputSourceManager.reload = InputSourceManager.reloadOrig;
                InputSourceManager.reloadOrig = undefined;
            }

            if (InputSourceManager._updateMruSourcesOrig instanceof Function) {
                InputSourceManager._updateMruSources =
                    InputSourceManager._updateMruSourcesOrig;
                InputSourceManager._updateMruSourcesOrig = undefined;
            }

            if (InputSourceManager._updateMruSettingsOrig instanceof Function) {
                InputSourceManager._updateMruSettings =
                    InputSourceManager._updateMruSettingsOrig;
                InputSourceManager._updateMruSettingsOrig = undefined;
            }

            // Bind to the original function.
            Main.wm.removeKeybinding('switch-input-source');
            InputSourceManager._keybindingAction = Main.wm.addKeybinding(
                'switch-input-source',
                new Gio.Settings({
                    schema_id: 'org.gnome.desktop.wm.keybindings',
                }),
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.ALL,
                InputSourceManager._switchInputSource.bind(InputSourceManager)
            );
            Main.wm.removeKeybinding('switch-input-source-backward');
            InputSourceManager._keybindingActionBackward =
                Main.wm.addKeybinding(
                    'switch-input-source-backward',
                    new Gio.Settings({
                        schema_id: 'org.gnome.desktop.wm.keybindings',
                    }),
                    Meta.KeyBindingFlags.IS_REVERSED,
                    Shell.ActionMode.ALL,
                    InputSourceManager._switchInputSource.bind(
                        InputSourceManager
                    )
                );

            // Load the MRU list from settings.
            InputSourceManager._mruSources = [];
            InputSourceManager._mruSourcesBackup = null;
            InputSourceManager._updateMruSources();
            // Save active source before lock screen.
            this.activeSource = InputSourceManager._currentSource;
            // InputSourcePopup assume the first one is selected,
            // so we re-activate current source to make it the first.
            if (
                InputSourceManager._currentSource !== null &&
                InputSourceManager._mruSources[0] !==
                    InputSourceManager._currentSource
            ) {
                InputSourceManager._currentSource.activate(true);
            }
        }
    }
);

// Enable drag to reposition candidate box
const IBusReposition = GObject.registerClass(
    class _IBusReposition extends GObject.Object {
        constructor() {
            super();
            CandidatePopup.reactive = true;
            this._buttonPressID = CandidatePopup.connect(
                'button-press-event',
                (actor, event) => {
                    if (
                        _eventHasButton(event, PRIMARY_BUTTON) &&
                        !this._mouseInCandidate
                    ) {
                        let [boxX, boxY] = CandidateDummyCursor.get_position();
                        let [mouseX, mouseY] = event.get_coords();
                        this._stopDrag();
                        CandidatePopup._relativePosX = mouseX - boxX;
                        CandidatePopup._relativePosY = mouseY - boxY;
                        _setGlobalCursor('MOVE');
                        this._location_handler = GLib.timeout_add(
                            GLib.PRIORITY_DEFAULT,
                            10,
                            this._updatePos.bind(this)
                        );
                    }
                }
            );

            this._mouseCandidateEnterID = CandidateArea.connect(
                'enter-event',
                () => {
                    this._mouseInCandidate = true;
                }
            );
            this._mouseCandidateLeaveID = CandidateArea.connect(
                'leave-event',
                () => {
                    this._mouseInCandidate = false;
                }
            );
            this._popupHideID = CandidatePopup.connect('hide', () =>
                this._stopDrag()
            );
            this._sideChangeID = CandidatePopup.connect(
                'arrow-side-changed',
                () => {
                    if (!this._location_handler) return;
                    CandidatePopup._relativePosY +=
                        _getArrowFlipOffsetY(CandidatePopup);
                    let [mouseX, mouseY] = global.get_pointer();
                    this._move(mouseX, mouseY);
                    CandidatePopup._border.queue_repaint();
                }
            );
        }

        _stopDrag() {
            if (this._location_handler) {
                GLib.source_remove(this._location_handler);
                this._location_handler = 0;
                _setGlobalCursor('DEFAULT');
            }
            CandidatePopup._relativePosX = null;
            CandidatePopup._relativePosY = null;
        }

        _move(x, y) {
            if (
                CandidatePopup._relativePosX === null ||
                CandidatePopup._relativePosY === null
            )
                return;
            let posX = Math.max(
                0,
                Math.round(x - CandidatePopup._relativePosX)
            );
            let posY = Math.max(
                0,
                Math.round(y - CandidatePopup._relativePosY)
            );
            if (global.stage?.width > 0)
                posX = Math.min(posX, Math.round(global.stage.width));
            if (global.stage?.height > 0)
                posY = Math.min(posY, Math.round(global.stage.height));
            CandidateDummyCursor.set_position(posX, posY);
            CandidatePopup.setPosition(CandidateDummyCursor, 0);
        }

        _updatePos() {
            let [mouse_x, mouse_y, mask] = global.get_pointer();
            this._move(mouse_x, mouse_y);
            mask &= Clutter.ModifierType.BUTTON1_MASK;
            if (mask) return GLib.SOURCE_CONTINUE;
            let state = new Map(
                Object.entries(
                    gsettings.get_value(Fields.CANDBOXPOS).deep_unpack()
                )
            );
            let [boxX, boxY] = CandidateDummyCursor.get_position();
            state.set('x', Math.max(0, Math.round(boxX)));
            state.set('y', Math.max(0, Math.round(boxY)));
            gsettings.set_value(
                Fields.CANDBOXPOS,
                new GLib.Variant('a{su}', Object.fromEntries(state))
            );
            this._stopDrag();
            return GLib.SOURCE_REMOVE;
        }

        destroy() {
            this._stopDrag();
            if (this._popupHideID)
                (CandidatePopup.disconnect(this._popupHideID),
                    (this._popupHideID = 0));
            if (this._buttonPressID)
                (CandidatePopup.disconnect(this._buttonPressID),
                    (this._buttonPressID = 0));
            if (this._sideChangeID)
                (CandidatePopup.disconnect(this._sideChangeID),
                    (this._sideChangeID = 0));
            if (this._mouseCandidateEnterID)
                (CandidateArea.disconnect(this._mouseCandidateEnterID),
                    (this._mouseCandidateEnterID = 0));
            if (this._mouseCandidateLeaveID)
                (CandidateArea.disconnect(this._mouseCandidateLeaveID),
                    (this._mouseCandidateLeaveID = 0));
        }
    }
);

/* Tray */
// Directly switch source with click
const IBusTrayClickSwitch = GObject.registerClass(
    {
        Properties: {
            traysswitchkey: GObject.param_spec_uint(
                'traysswitchkey',
                'traysswitchkey',
                'traysswitchkey',
                0,
                1,
                0,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusTrayClickSwitch extends GObject.Object {
        constructor() {
            super();
            gsettings.bind(
                Fields.TRAYSSWITCHKEY,
                this,
                'traysswitchkey',
                Gio.SettingsBindFlags.GET
            );
        }

        _disconnectClickHandler() {
            const indicator = this._indicator;
            this._indicator = null;
            if (
                this._clickRecognizeID &&
                indicator?._clickGesture?.disconnect instanceof Function
            )
                indicator._clickGesture.disconnect(this._clickRecognizeID);
            this._clickRecognizeID = 0;
            if (this._buttonPressID && indicator)
                indicator.disconnect(this._buttonPressID);
            this._buttonPressID = 0;
        }

        _activateInputMode() {
            _activateInputMode();
            _getInputSourceIndicator()?.menu?.close();
        }

        _connectClickGesture(indicator, keyNum) {
            const clickGesture = indicator?._clickGesture;
            if (!clickGesture || !(clickGesture.connect instanceof Function))
                return false;

            this._clickRecognizeID = clickGesture.connect(
                'recognize',
                gesture => {
                    const button =
                        gesture.get_button instanceof Function
                            ? gesture.get_button()
                            : 0;
                    if (button === keyNum) this._activateInputMode();
                }
            );
            return true;
        }

        set traysswitchkey(traysswitchkey) {
            const keyNum =
                traysswitchkey === 0 ? PRIMARY_BUTTON : SECONDARY_BUTTON;
            this._disconnectClickHandler();
            const indicator = _getInputSourceIndicator();
            if (!indicator) return;
            this._indicator = indicator;

            // GNOME 50+ panel buttons are activated through Clutter.ClickGesture
            // and may not emit button-press-event reliably.
            if (this._connectClickGesture(indicator, keyNum)) return;

            this._buttonPressID = indicator.connect(
                'button-press-event',
                (_actor, event) => {
                    if (_eventHasButton(event, keyNum))
                        this._activateInputMode();
                }
            );
        }

        destroy() {
            this._disconnectClickHandler();
        }
    }
);

/* Indicator */
const FOCUS_OUT_GRACE_MS = 150;
const FOCUS_CURSOR_FALLBACK_MS = 40;
const FOCUS_CURSOR_STALE_US = 250_000;
const FOCUS_RECHECK_US = 120_000;
const TOGGLE_WINDOW_US = 400_000;
const FocusShow = {
    NONE: 0,
    NEW: 1,
    RECHECK: 2,
};
const ToggleState = {
    NONE: 0,
    PENDING: 1,
    DEFERRED: 2,
};

const IBusInputSourceIndicator = GObject.registerClass(
    {
        Properties: {
            inputindtog: GObject.param_spec_boolean(
                'inputindtog',
                'inputindtog',
                'inputindtog',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            inputindASCII: GObject.param_spec_boolean(
                'inputindASCII',
                'inputindASCII',
                'inputindASCII',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            inputindsingle: GObject.param_spec_boolean(
                'inputindsingle',
                'inputindsingle',
                'inputindsingle',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            inputindrigc: GObject.param_spec_boolean(
                'inputindrigc',
                'inputindrigc',
                'inputindrigc',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            inputindscroll: GObject.param_spec_boolean(
                'inputindscroll',
                'inputindscroll',
                'inputindscroll',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            inputindanim: GObject.param_spec_uint(
                'inputindanim',
                'inputindanim',
                'inputindanim',
                0,
                3,
                1,
                GObject.ParamFlags.READWRITE
            ),
            inputindusef: GObject.param_spec_boolean(
                'inputindusef',
                'inputindusef',
                'inputindusef',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            fontname: GObject.param_spec_string(
                'fontname',
                'fontname',
                'font name',
                'Sans 16',
                GObject.ParamFlags.WRITABLE
            ),
            useinputindlclk: GObject.param_spec_boolean(
                'useinputindlclk',
                'useinputindlclk',
                'useinputindlclk',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            inputindlclick: GObject.param_spec_uint(
                'inputindlclick',
                'inputindlclick',
                'inputindlclick',
                0,
                1,
                0,
                GObject.ParamFlags.WRITABLE
            ),
            useindopacity: GObject.param_spec_boolean(
                'useindopacity',
                'useindopacity',
                'useindopacity',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            indopacity: GObject.param_spec_uint(
                'indopacity',
                'indopacity',
                'indopacity',
                0,
                255,
                255,
                GObject.ParamFlags.WRITABLE
            ),
            useindshowd: GObject.param_spec_boolean(
                'useindshowd',
                'useindshowd',
                'useindshowd',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            inputindshow: GObject.param_spec_uint(
                'inputindshow',
                'inputindshow',
                'inputindshow',
                1,
                5,
                1,
                GObject.ParamFlags.WRITABLE
            ),
            useindautohid: GObject.param_spec_boolean(
                'useindautohid',
                'useindautohid',
                'useindautohid',
                true,
                GObject.ParamFlags.WRITABLE
            ),
            inputindhid: GObject.param_spec_uint(
                'inputindhid',
                'inputindhid',
                'inputindhid',
                1,
                5,
                1,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusInputSourceIndicator extends BoxPointer.BoxPointer {
        /* Main */
        constructor() {
            super(St.Side.TOP);
            this.font_style = '';
            this.opacity_style = '';
            this.visible = false;
            this._panelService = null;
            this._panelServiceSignals = [];
            this._signals = [];
            this._contextSyncCancellable = null;
            this._isOpen = false;
            this._hasFocus = false;
            this._hasCursorPos = false;
            this._focusShow = FocusShow.NONE;
            this._recheckDeadlineUs = 0;
            this._lastFocusPath = null;
            this._pendingCursorRect = null;
            this._lastWindowCursorRect = null;
            this._needsFreshCursorForWindow = false;
            this._showDelayElapsed = false;
            this._toggleState = ToggleState.NONE;
            this._toggleDeadlineUs = 0;
            this._lastSourceKey = '';
            this._lastWindow = InputSourceManager._getCurrentWindow();
            this._showDelayId = 0;
            this._autoHideId = 0;
            this._focusOutId = 0;
            this._cursorLostId = 0;
            this._focusFallbackId = 0;
            this._candidateIdleId = 0;
            this.style_class = 'candidate-popup-boxpointer';
            this._dummyCursor = new Clutter.Actor({opacity: 0});
            const inputPanelGroup = global.compositor.get_input_panel_group?.();
            if (inputPanelGroup?.get_parent() === Main.layoutManager.uiGroup) {
                inputPanelGroup.add_child(this._dummyCursor);
                inputPanelGroup.add_child(this);
            } else {
                Main.layoutManager.uiGroup.add_child(this._dummyCursor);
                Main.layoutManager.addTopChrome(this);
            }
            let box = new St.BoxLayout({
                style_class: 'candidate-popup-content',
                orientation: Clutter.Orientation.VERTICAL,
            });
            this.bin.set_child(box);
            this._inputIndicatorLabel = new St.Label({
                style_class: 'candidate-popup-text',
                visible: true,
            });
            box.add_child(this._inputIndicatorLabel);

            this._child_opacity = [];
            let candidate_child = this.bin.get_children();
            for (let i in candidate_child) {
                this._child_opacity.push(candidate_child[i].get_opacity());
            }

            if (Clutter.ScrollController) {
                this._scrollController = new Clutter.ScrollController({
                    flags:
                        Clutter.ScrollControllerFlags.DISCRETE |
                        Clutter.ScrollControllerFlags.SCROLL_VERTICAL,
                });
                this._scrollControllerID = this._scrollController.connect(
                    'scroll',
                    (_controller, _sprite, _source, _dx, dy) => {
                        if (this.use_scroll && dy !== 0) _activateInputMode();
                    }
                );
                this.add_action(this._scrollController);
            }

            this._bindSettings();

            const onWindowChanged = () => this._onWindowChanged();
            const onSource = k => () => this._onInputSourceChanged(k);
            for (const [obj, sig, fn] of [
                [
                    IBusManager,
                    'ready',
                    () => {
                        if (this._syncPanelService()) this._syncSourceState();
                    },
                ],
                [InputSourceManager, 'current-source-changed', onSource(false)],
                [InputSourceManager, 'keymap-changed', onSource(true)],
                [
                    CandidatePopup,
                    'notify::visible',
                    () => this._onCandidatePopupVisibleChanged(),
                ],
                [Main.overview, 'hidden', onWindowChanged],
                [Main.overview, 'showing', onWindowChanged],
                [global.display, 'notify::focus-window', onWindowChanged],
            ])
                this._signals.push([obj, obj.connect(sig, fn)]);

            this._syncPanelService();
            this._syncSourceState();
        }

        _clearSource(...props) {
            for (const prop of props) {
                if (this[prop]) {
                    GLib.source_remove(this[prop]);
                    this[prop] = 0;
                }
            }
        }

        _cancelContextSync() {
            this._contextSyncCancellable?.cancel();
            this._contextSyncCancellable = null;
        }

        _clearFocusShow() {
            this._focusShow = FocusShow.NONE;
            this._recheckDeadlineUs = 0;
        }

        _expireFocusRecheck() {
            if (
                this._focusShow === FocusShow.RECHECK &&
                GLib.get_monotonic_time() > this._recheckDeadlineUs
            )
                this._clearFocusShow();
        }

        _clearToggleState() {
            this._toggleState = ToggleState.NONE;
            this._toggleDeadlineUs = 0;
        }

        _syncSourceState({key, label} = _getCurrentInputSourceInfo()) {
            this._lastSourceKey = key;
            this._inputIndicatorLabel.text = label;
        }

        _onInputSourceChanged(fromKeymap = false) {
            const info = _getCurrentInputSourceInfo();
            const sameSource = info.key === this._lastSourceKey;
            // A keymap rebuild temporarily replaces the IBus mode with shortName.
            if (fromKeymap && sameSource && info.key.startsWith('ibus:'))
                return;
            const changed =
                this._lastSourceKey &&
                (!sameSource || info.label !== this._inputIndicatorLabel.text);
            this._syncSourceState(info);
            if (changed) this._triggerToggle();
            else this._hideIfDisallowed();
        }

        _hideIfDisallowed() {
            if (
                (this._isOpen || this._showDelayId) &&
                !this._isInputLabelAllowed()
            )
                this._updateVisibility();
        }

        _getActiveSwitcher() {
            const indicator = _getInputSourceIndicator();
            return (
                InputSourceManager?._switcherPopup ??
                (indicator?.menu?.isOpen ? indicator.menu : null)
            );
        }

        _isTogglePending() {
            return (
                this._toggleState === ToggleState.DEFERRED ||
                (this._toggleState === ToggleState.PENDING &&
                    this._toggleDeadlineUs > 0 &&
                    GLib.get_monotonic_time() <= this._toggleDeadlineUs)
            );
        }

        _isInputLabelAllowed() {
            const text = this._inputIndicatorLabel?.text;
            if (!text) return false;
            if (this.onlyASCII && !ASCIIMODES.includes(text)) return false;
            if (this.ignoreSingleModeIME && IgnoreModes.includes(text))
                return false;
            return true;
        }

        _isInvalidCursorRect(x, y, w, h) {
            if (![x, y, w, h].every(v => Number.isFinite(v) && v >= 0))
                return true;
            const rw = Math.round(w);
            const rh = Math.round(h);
            return (
                (rw === 0 && rh === 0) ||
                (Math.round(x) === 0 &&
                    Math.round(y) === 0 &&
                    rw <= 1 &&
                    rh <= 1)
            );
        }

        _resetFocusState(
            animation = BoxPointer.PopupAnimation.NONE,
            keepToggle = false
        ) {
            this._clearSource(
                '_focusOutId',
                '_cursorLostId',
                '_focusFallbackId',
                '_candidateIdleId'
            );
            this._hasFocus = false;
            this._hasCursorPos = false;
            this._clearFocusShow();
            this._pendingCursorRect = null;
            if (!keepToggle) {
                this._clearToggleState();
                this._lastFocusPath = null;
                this._lastWindowCursorRect = null;
            }
            this._closeIndicator(animation);
        }

        _scheduleFocusOut() {
            this._cancelContextSync();
            this._clearSource('_cursorLostId', '_focusFallbackId');
            this._pendingCursorRect = null;
            if (this._focusOutId) return;
            if (this._hasCursorPos && this._lastWindowCursorRect)
                this._lastWindowCursorRect.timeUs = GLib.get_monotonic_time();
            const switcher = this._getActiveSwitcher();
            let pausedForSwitcher = false;
            this._focusOutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                FOCUS_OUT_GRACE_MS,
                () => {
                    if (switcher && this._getActiveSwitcher() === switcher) {
                        if (this._lastWindowCursorRect)
                            this._lastWindowCursorRect.timeUs =
                                GLib.get_monotonic_time();
                        if (pausedForSwitcher) return GLib.SOURCE_CONTINUE;
                        pausedForSwitcher = true;
                        this._hasFocus = false;
                        this._hasCursorPos = false;
                        this._clearFocusShow();
                        this._closeIndicator();
                        return GLib.SOURCE_CONTINUE;
                    }
                    this._focusOutId = 0;
                    this._resetFocusState(
                        BoxPointer.PopupAnimation[this.animation],
                        this._isTogglePending()
                    );
                    return GLib.SOURCE_REMOVE;
                }
            );
        }

        _scheduleCursorLost() {
            this._clearSource('_focusFallbackId');
            this._pendingCursorRect = null;
            if (
                this._focusOutId ||
                this._cursorLostId ||
                (!this._hasCursorPos && !this._isOpen)
            )
                return;
            this._cursorLostId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                FOCUS_OUT_GRACE_MS,
                () => {
                    this._cursorLostId = 0;
                    this._hasCursorPos = false;
                    this._lastWindowCursorRect = null;
                    this._recheckDeadlineUs = 0;
                    if (this._hasFocus) this._focusShow = FocusShow.NEW;
                    this._closeIndicator();
                    return GLib.SOURCE_REMOVE;
                }
            );
        }

        _isRectInWindow(rect, win) {
            if (global.stage.key_focus || !win?.get_frame_rect) return true;
            const frame = win.get_frame_rect();
            return (
                rect.x >= frame.x &&
                rect.x <= frame.x + frame.width &&
                rect.y >= frame.y &&
                rect.y <= frame.y + frame.height
            );
        }

        _isUsablePendingRect(rect, win) {
            return Boolean(
                rect &&
                rect.window === win &&
                GLib.get_monotonic_time() - rect.timeUs <=
                    FOCUS_CURSOR_STALE_US &&
                this._isRectInWindow(rect, win)
            );
        }

        _scheduleFocusFallback() {
            this._clearSource('_focusFallbackId');
            const initialWin = InputSourceManager._getCurrentWindow();
            if (
                this._needsFreshCursorForWindow ||
                !this._isUsablePendingRect(this._pendingCursorRect, initialWin)
            ) {
                this._pendingCursorRect = null;
                return;
            }
            this._focusFallbackId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                FOCUS_CURSOR_FALLBACK_MS,
                () => {
                    this._focusFallbackId = 0;
                    const rect = this._pendingCursorRect;
                    this._pendingCursorRect = null;
                    if (
                        !rect ||
                        !this._hasFocus ||
                        this._focusOutId ||
                        this._needsFreshCursorForWindow
                    ) {
                        this._showDelayElapsed = false;
                        return GLib.SOURCE_REMOVE;
                    }
                    const win = InputSourceManager._getCurrentWindow();
                    if (rect.window === win && this._isRectInWindow(rect, win))
                        this._applyCursorGeometry(
                            rect.x,
                            rect.y,
                            rect.w,
                            rect.h
                        );
                    else if (this._showDelayElapsed || this._isTogglePending())
                        this._updateVisibility();
                    return GLib.SOURCE_REMOVE;
                }
            );
        }

        _onCandidatePopupVisibleChanged() {
            this._clearSource('_candidateIdleId');
            if (CandidatePopup.visible) {
                this._updateVisibility();
                return;
            }
            // Defer past synchronous panelService::focus-out dispatch since
            // CandidatePopup closes before our focus-out handler runs.
            this._candidateIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._candidateIdleId = 0;
                if (!CandidatePopup.visible && !this._focusOutId)
                    this._updateVisibility();
                return GLib.SOURCE_REMOVE;
            });
        }

        _disconnectPanelService(disconnectSignals = true) {
            this._cancelContextSync();
            const panelService = this._panelService;
            this._panelService = null;
            if (disconnectSignals && panelService) {
                for (const id of this._panelServiceSignals)
                    panelService.disconnect(id);
            }
            this._panelServiceSignals = [];
        }

        _syncPanelService() {
            if (IBusManager._panelService === this._panelService) return false;
            this._connectPanelService(IBusManager._panelService);
            if (this._panelService)
                console.log(_('IBus panel service connected!'));
            return true;
        }

        _syncCurrentInputContext() {
            const ibus = IBusManager?._ibus;
            if (
                !ibus?.is_connected?.() ||
                typeof ibus.current_input_context_async !== 'function'
            )
                return;
            const startWindow = InputSourceManager._getCurrentWindow();
            const cancellable = new Gio.Cancellable();
            this._contextSyncCancellable = cancellable;
            ibus.current_input_context_async(-1, cancellable, (bus, res) => {
                const isCurrent = this._contextSyncCancellable === cancellable;
                if (isCurrent) this._contextSyncCancellable = null;
                let path;
                try {
                    path = bus.current_input_context_async_finish(res);
                } catch {
                    return;
                }
                if (
                    !isCurrent ||
                    cancellable.is_cancelled() ||
                    InputSourceManager._getCurrentWindow() !== startWindow ||
                    typeof path !== 'string' ||
                    !path ||
                    path.endsWith('/InputContext_1')
                )
                    return;
                this._hasFocus = true;
                this._lastFocusPath = path;
                const rect = this._pendingCursorRect;
                if (this._isUsablePendingRect(rect, startWindow))
                    this._applyCursorGeometry(rect.x, rect.y, rect.w, rect.h);
            });
        }

        _connectPanelService(panelService) {
            this._disconnectPanelService(true);
            this._panelService = panelService;
            if (!panelService) {
                this._resetFocusState(BoxPointer.PopupAnimation.NONE);
                return;
            }

            const on = (sig, cb) =>
                this._panelServiceSignals.push(panelService.connect(sig, cb));
            on('destroy', () => {
                if (this._panelService !== panelService) return;
                this._disconnectPanelService(false);
                this._resetFocusState(BoxPointer.PopupAnimation.NONE);
            });
            on('set-cursor-location', (_ps, x, y, w, h) => {
                if (this._isInvalidCursorRect(x, y, w, h)) {
                    this._scheduleCursorLost();
                    return;
                }
                const focusWindow = global.display.focus_window;
                let rect = new Mtk.Rectangle({x, y, width: w, height: h});
                if (!global.stage.key_focus && focusWindow)
                    rect = focusWindow.protocol_to_stage_rect(rect);
                this._setDummyCursorGeometry(
                    rect.x,
                    rect.y,
                    rect.width,
                    rect.height
                );
            });
            try {
                on('set-cursor-location-relative', (_ps, x, y, w, h) => {
                    if (this._isInvalidCursorRect(x, y, w, h)) {
                        this._scheduleCursorLost();
                        return;
                    }
                    const focusWindow = global.display.focus_window;
                    const windowActor = focusWindow?.get_compositor_private();
                    if (!windowActor) return;
                    const rect = focusWindow.protocol_to_stage_rect(
                        new Mtk.Rectangle({x, y, width: w, height: h})
                    );
                    const scale = windowActor.get_resource_scale();
                    this._setDummyCursorGeometry(
                        windowActor.x + rect.x / scale,
                        windowActor.y + rect.y / scale,
                        rect.width / scale,
                        rect.height / scale
                    );
                });
            } catch (e) {
                // Only recent IBus versions support this signal for Wayland clients.
                console.log(e);
            }
            on('focus-in', (_ps, path) => this._onFocusIn(path));
            on('focus-out', () => {
                this._clearSource('_candidateIdleId');
                this._scheduleFocusOut();
            });
            this._syncCurrentInputContext();
        }

        _samePath(a, b) {
            return !a || !b || a === b;
        }

        _seedToggleCursorFallback(path) {
            const saved = this._lastWindowCursorRect;
            if (
                !saved ||
                this._needsFreshCursorForWindow ||
                saved.window !== InputSourceManager._getCurrentWindow() ||
                this._isUsablePendingRect(
                    this._pendingCursorRect,
                    saved.window
                ) ||
                !this._samePath(path, saved.path)
            )
                return;
            if (
                GLib.get_monotonic_time() - saved.timeUs >
                FOCUS_CURSOR_STALE_US
            ) {
                this._lastWindowCursorRect = null;
                return;
            }
            this._pendingCursorRect = {...saved};
        }

        _matchesLastCursorRect(x, y, w, h, win) {
            const rect = this._lastWindowCursorRect;
            return Boolean(
                rect &&
                rect.window === win &&
                this._samePath(this._lastFocusPath, rect.path) &&
                rect.x === x &&
                rect.y === y &&
                rect.w === w &&
                rect.h === h
            );
        }

        _enterFocusFallback(path, recheck, isTogglePending) {
            if (recheck) {
                this._focusShow = FocusShow.RECHECK;
                this._recheckDeadlineUs =
                    GLib.get_monotonic_time() + FOCUS_RECHECK_US;
            } else {
                this._focusShow = FocusShow.NEW;
                this._recheckDeadlineUs = 0;
                this._hasCursorPos = false;
                this._closeIndicator(BoxPointer.PopupAnimation.NONE);
            }
            if (isTogglePending) this._seedToggleCursorFallback(path);
            this._scheduleFocusFallback();
            if (
                recheck &&
                this._showDelayElapsed &&
                !this._pendingCursorRect &&
                !CandidatePopup.visible
            )
                this._updateVisibility();
        }

        _onFocusIn(path) {
            if (path?.endsWith('/InputContext_1')) return;
            this._cancelContextSync();
            const hadFocus = this._hasFocus;
            const hadPendingFocusOut = this._focusOutId !== 0;
            const isTogglePending = this._isTogglePending();
            const isSameContext = this._samePath(path, this._lastFocusPath);
            const canReuseCursor =
                isSameContext &&
                this._hasCursorPos &&
                !this._needsFreshCursorForWindow;
            this._clearSource(
                '_focusOutId',
                '_cursorLostId',
                '_focusFallbackId'
            );
            this._hasFocus = true;
            if (path) this._lastFocusPath = path;

            if (isTogglePending && canReuseCursor) {
                this._clearFocusShow();
                this._scheduleFocusFallback();
                if (!CandidatePopup.visible) this._updateVisibility();
                return;
            }
            const recheck = hadFocus && hadPendingFocusOut && canReuseCursor;
            if (recheck || !hadFocus || hadPendingFocusOut || !isSameContext)
                this._enterFocusFallback(path, recheck, isTogglePending);
            else if (!CandidatePopup.visible) this._updateVisibility();
        }

        _setDummyCursorGeometry(x, y, w, h) {
            if (this._isInvalidCursorRect(x, y, w, h)) {
                this._scheduleCursorLost();
                return;
            }
            const posX = Math.round(x);
            const posY = Math.round(y);
            const width = Math.max(0, Math.round(w));
            const height = Math.max(0, Math.round(h));

            // Stash pre-focus-in cursor updates without marking focus active
            // or clearing a pending focus-out.
            if (!this._hasFocus || this._focusOutId) {
                this._pendingCursorRect = {
                    x: posX,
                    y: posY,
                    w: width,
                    h: height,
                    window: InputSourceManager._getCurrentWindow(),
                    timeUs: GLib.get_monotonic_time(),
                };
                return;
            }

            this._applyCursorGeometry(posX, posY, width, height);
        }

        _applyCursorGeometry(posX, posY, width, height) {
            this._clearSource('_cursorLostId', '_focusFallbackId');
            this._pendingCursorRect = null;
            const currentWindow = InputSourceManager._getCurrentWindow();
            this._expireFocusRecheck();
            const sameCaret = this._matchesLastCursorRect(
                posX,
                posY,
                width,
                height,
                currentWindow
            );
            if (this._focusShow === FocusShow.RECHECK && !sameCaret) {
                this._focusShow = FocusShow.NEW;
                this._recheckDeadlineUs = 0;
            }
            const sameGeometry = this._hasCursorPos && sameCaret;

            this._hasCursorPos = true;
            this._needsFreshCursorForWindow = false;
            this._lastWindowCursorRect = {
                x: posX,
                y: posY,
                w: width,
                h: height,
                path: this._lastFocusPath,
                window: currentWindow,
                timeUs: GLib.get_monotonic_time(),
            };
            if (!sameGeometry || !this._isOpen) {
                this._dummyCursor.set_position(posX, posY);
                this._dummyCursor.set_size(width, height);
                if (this._isOpen) this.setPosition(this._dummyCursor, 0);
            }

            if (
                sameGeometry &&
                !this._isTogglePending() &&
                this._focusShow !== FocusShow.NEW &&
                (this._isOpen || this._showDelayId)
            )
                return;

            this._updateVisibility();
        }

        _closeIndicator(animation = BoxPointer.PopupAnimation[this.animation]) {
            this._stopDrag();
            this._clearSource('_autoHideId', '_showDelayId');
            this._showDelayElapsed = false;
            const wasOpen = this._isOpen;
            this._isOpen = false;
            if (
                this.visible &&
                (wasOpen || animation === BoxPointer.PopupAnimation.NONE)
            )
                this.close(animation);
        }

        vfunc_allocate(box) {
            // uiGroup has no_layout set, so ClutterStage runs shallow relayouts
            // in LIFO order; ensure _dummyCursor is allocated before
            // BoxPointer._reposition() reads its transformed extents.
            const cursor = this._dummyCursor;
            if (cursor?.mapped && !cursor.has_allocation()) {
                const [x, y] = cursor.get_position();
                cursor.allocate_preferred_size(x, y);
            }
            super.vfunc_allocate(box);
        }

        _showIndicator() {
            const shouldOpen = !this._isOpen;
            this._isOpen = true;
            this.setPosition(this._dummyCursor, 0);
            const {keyboardBox} = Main.layoutManager;
            const parent = this.get_parent();
            if (parent && keyboardBox?.get_parent() === parent) {
                parent.set_child_above_sibling(this._dummyCursor, keyboardBox);
                parent.set_child_above_sibling(this, this._dummyCursor);
            }
            if (shouldOpen)
                this.open(BoxPointer.PopupAnimation[this.animation]);
            this._clearSource('_autoHideId');
            if (this.enableAutoHide)
                this._autoHideId = GLib.timeout_add_seconds(
                    GLib.PRIORITY_DEFAULT,
                    this.hideTime,
                    () => {
                        this._autoHideId = 0;
                        this._closeIndicator();
                        return GLib.SOURCE_REMOVE;
                    }
                );
        }

        _syncWindow() {
            const currentWindow = InputSourceManager._getCurrentWindow();
            if (currentWindow !== this._lastWindow) {
                this._lastWindow = currentWindow;
                this._cancelContextSync();
                this._needsFreshCursorForWindow = true;
                this._resetFocusState(BoxPointer.PopupAnimation.NONE);
            }
            return currentWindow;
        }

        _triggerToggle() {
            const currentWindow = this._syncWindow();
            if (!currentWindow && !global.stage.key_focus) {
                this._clearToggleState();
                this._closeIndicator();
                return;
            }
            this._toggleState = ToggleState.PENDING;
            this._toggleDeadlineUs =
                GLib.get_monotonic_time() + TOGGLE_WINDOW_US;
            this._updateVisibility();
        }

        _scheduleShowDelay() {
            this._closeIndicator(BoxPointer.PopupAnimation.NONE);
            this._showDelayId = GLib.timeout_add_seconds(
                GLib.PRIORITY_DEFAULT,
                this.showTime,
                () => {
                    this._showDelayId = 0;
                    if (
                        this._focusOutId ||
                        this._cursorLostId ||
                        this._focusFallbackId
                    ) {
                        this._showDelayElapsed = true;
                        return GLib.SOURCE_REMOVE;
                    }
                    if (
                        !this.onlyOnToggle &&
                        this._hasFocus &&
                        this._hasCursorPos &&
                        !CandidatePopup.visible &&
                        this._isInputLabelAllowed()
                    )
                        this._showIndicator();
                    return GLib.SOURCE_REMOVE;
                }
            );
        }

        _canShowNow(isToggle, allowShow) {
            if (this._focusFallbackId || this._focusOutId || this._cursorLostId)
                return false;
            if (
                !isToggle &&
                !this._showDelayElapsed &&
                this._focusShow === FocusShow.RECHECK
            )
                return false;
            return !this.onlyOnToggle || allowShow;
        }

        _updateVisibility() {
            this._expireFocusRecheck();
            if (
                !Main.layoutManager.monitors?.length ||
                !this._isInputLabelAllowed()
            ) {
                this._clearToggleState();
                this._clearFocusShow();
                this._closeIndicator();
                return;
            }
            if (CandidatePopup.visible) {
                if (this._isTogglePending())
                    this._toggleState = ToggleState.DEFERRED;
                else this._clearToggleState();
                this._clearFocusShow();
                this._closeIndicator(BoxPointer.PopupAnimation.NONE);
                return;
            }
            const isToggle = this._isTogglePending();
            const allowShow = isToggle || this._focusShow === FocusShow.NEW;
            if (!this._hasFocus || !this._hasCursorPos) {
                if (!allowShow) this._closeIndicator();
                return;
            }
            if (!this._canShowNow(isToggle, allowShow)) return;

            const showDelayElapsed = this._showDelayElapsed;
            this._clearToggleState();
            this._clearFocusShow();
            this._clearSource('_autoHideId', '_showDelayId');
            this._showDelayElapsed = false;

            if (
                this.enableShowDelay &&
                !showDelayElapsed &&
                !isToggle &&
                !this.onlyOnToggle
            )
                this._scheduleShowDelay();
            else this._showIndicator();
        }

        _onWindowChanged() {
            if (this._syncPanelService()) this._syncSourceState();
            const currentWindow = this._syncWindow();
            if (!currentWindow && !global.stage.key_focus) {
                this._clearToggleState();
                this._closeIndicator();
            }
        }

        /* Settings */
        // Indicate only when switching input source
        set inputindtog(inputindtog) {
            this.onlyOnToggle = inputindtog;
            if (inputindtog) {
                this._clearSource('_showDelayId');
                this._showDelayElapsed = false;
            }
        }

        // Indicate only when using ASCII mode
        set inputindASCII(inputindASCII) {
            this.onlyASCII = inputindASCII;
            this._hideIfDisallowed();
        }

        // Don't indicate when using single mode IME
        set inputindsingle(inputindsingle) {
            this.ignoreSingleModeIME = inputindsingle;
            this._hideIfDisallowed();
        }

        _updateReactive() {
            this.reactive = Boolean(
                this._buttonRightPressID ||
                this.use_scroll ||
                this.enableLeftClick
            );
        }

        // Enable right click to close indicator
        set inputindrigc(inputindrigc) {
            if (this._buttonRightPressID)
                (this.disconnect(this._buttonRightPressID),
                    (this._buttonRightPressID = 0));
            if (inputindrigc) {
                this._buttonRightPressID = this.connect(
                    'button-press-event',
                    (_actor, event) => {
                        if (_eventHasButton(event, SECONDARY_BUTTON)) {
                            this._clearToggleState();
                            this._clearFocusShow();
                            this._closeIndicator();
                        }
                    }
                );
            }
            this._updateReactive();
        }

        // Enable scroll to switch input source
        set inputindscroll(inputindscroll) {
            this.use_scroll = inputindscroll;
            if (this._scrollController)
                this._scrollController.enabled = Boolean(inputindscroll);
            this._updateReactive();
        }

        vfunc_scroll_event(event) {
            if (!this._scrollController && this.use_scroll)
                switch (event.get_scroll_direction()) {
                    case Clutter.ScrollDirection.UP:
                    case Clutter.ScrollDirection.DOWN:
                        _activateInputMode();
                        break;
                }
            return Clutter.EVENT_PROPAGATE;
        }

        // Indicator popup animation
        set inputindanim(inputindanim) {
            this.animation = INDICATORANI[inputindanim];
        }

        // Use custom font
        set inputindusef(inputindusef) {
            this.useCustomFont = inputindusef;
            this._update_font();
        }

        set fontname(fontname) {
            this.fontName = fontname;
            this._update_font();
        }

        _update_font() {
            if (this.useCustomFont && this.fontName) {
                let scale = 15 / 16; // the fonts-size difference between index and candidate
                let desc = Pango.FontDescription.from_string(this.fontName);
                let get_weight = () => {
                    try {
                        return desc.get_weight();
                    } catch (e) {
                        return parseInt(e.message);
                    }
                }; // hack for Pango.Weight enumeration exception (eg: 290) in some fonts
                this.font_style =
                    'font-weight: %d; font-family: "%s"; font-size: %dpt; font-style: %s;'.format(
                        get_weight(),
                        desc.get_family(),
                        (desc.get_size() / Pango.SCALE) * scale,
                        Object.keys(Pango.Style)[desc.get_style()].toLowerCase()
                    );
                this.set_style(this.opacity_style + this.font_style);
            } else {
                this.font_style = '';
                this.set_style(this.opacity_style + this.font_style);
            }
        }

        // Enable indicator left click
        set useinputindlclk(useinputindlclk) {
            this.enableLeftClick = useinputindlclk;
            this._update_lclick();
        }

        set inputindlclick(inputindlclick) {
            this.leftClickFunction = inputindlclick;
            this._update_lclick();
        }

        _update_lclick() {
            this._destroy_lclick();
            if (this.enableLeftClick)
                if (this.leftClickFunction) {
                    this._use_switch();
                } else {
                    this._use_move();
                }
            this._updateReactive();
        }

        _use_switch() {
            this._buttonPressID = this.connect(
                'button-press-event',
                (actor, event) => {
                    if (_eventHasButton(event, PRIMARY_BUTTON))
                        _activateInputMode();
                }
            );
        }

        _use_move() {
            this._buttonPressID = this.connect(
                'button-press-event',
                (actor, event) => {
                    if (_eventHasButton(event, PRIMARY_BUTTON)) {
                        let [boxX, boxY] = this._dummyCursor.get_position();
                        let [mouseX, mouseY] = event.get_coords();
                        this._stopDrag();
                        this._relativePosX = mouseX - boxX;
                        this._relativePosY = mouseY - boxY;
                        _setGlobalCursor('MOVE');
                        this._location_handler = GLib.timeout_add(
                            GLib.PRIORITY_DEFAULT,
                            10,
                            this._updatePos.bind(this)
                        );
                    }
                }
            );
            this._dragHideID = this.connect('hide', () => this._stopDrag());
            this._sideChangeID = this.connect('arrow-side-changed', () => {
                if (!this._location_handler) return;
                this._relativePosY += _getArrowFlipOffsetY(this);
                let [mouseX, mouseY] = global.get_pointer();
                this._move(mouseX, mouseY);
                this._border.queue_repaint();
            });
        }

        _stopDrag() {
            if (this._location_handler) {
                GLib.source_remove(this._location_handler);
                this._location_handler = 0;
                _setGlobalCursor('DEFAULT');
            }
            this._relativePosX = null;
            this._relativePosY = null;
        }

        _move(x, y) {
            if (this._relativePosX === null || this._relativePosY === null)
                return;
            this._dummyCursor.set_position(
                Math.round(x - this._relativePosX),
                Math.round(y - this._relativePosY)
            );
            this.setPosition(this._dummyCursor, 0);
        }

        _updatePos() {
            let [mouse_x, mouse_y, mask] = global.get_pointer();
            this._move(mouse_x, mouse_y);
            mask &= Clutter.ModifierType.BUTTON1_MASK;
            if (mask) return GLib.SOURCE_CONTINUE;
            this._stopDrag();
            return GLib.SOURCE_REMOVE;
        }

        _destroy_lclick() {
            this._stopDrag();
            if (this._dragHideID)
                (this.disconnect(this._dragHideID), (this._dragHideID = 0));
            if (this._buttonPressID)
                (this.disconnect(this._buttonPressID),
                    (this._buttonPressID = 0));
            if (this._sideChangeID)
                (this.disconnect(this._sideChangeID), (this._sideChangeID = 0));
        }

        // Indicator Opacity
        set useindopacity(useindopacity) {
            this._use_opacity = useindopacity;
            this._update_opacity();
        }

        set indopacity(indopacity) {
            this._opacity = indopacity;
            this._update_opacity();
        }

        _update_opacity() {
            if (this._themeContextChangedID)
                (this._themeContext.disconnect(this._themeContextChangedID),
                    (this._themeContextChangedID = 0));

            if (this._use_opacity && this._opacity) {
                let candidate_child = this.bin.get_children();
                for (let i in candidate_child)
                    candidate_child[i].set_opacity(this._opacity);

                // To get the theme color and modify its opacity
                this.opacity_style = '';
                this.set_style(this.opacity_style + this.font_style);
                let themeNode = this.get_theme_node();
                let backgroundColor = themeNode.get_color(
                    '-arrow-background-color'
                );
                if (backgroundColor.alpha !== 0) {
                    this.opacity_style =
                        '-arrow-background-color: rgba(%d, %d, %d, %f);'.format(
                            backgroundColor.red,
                            backgroundColor.green,
                            backgroundColor.blue,
                            this._opacity / 255
                        );
                }
                this.set_style(this.opacity_style + this.font_style);
                this._themeContext = St.ThemeContext.get_for_stage(
                    global.stage
                );
                this._themeContextChangedID = this._themeContext.connect(
                    'changed',
                    this._update_opacity.bind(this)
                );
            } else {
                if (this._child_opacity) {
                    let candidate_child = this.bin.get_children();
                    for (let i in candidate_child)
                        candidate_child[i].set_opacity(this._child_opacity[i]);
                }

                this.opacity_style = '';
                this.set_style(this.opacity_style + this.font_style);
            }
        }

        // Enable indicator show delay
        set useindshowd(useindshowd) {
            this.enableShowDelay = useindshowd;
        }

        set inputindshow(inputindshow) {
            this.showTime = inputindshow;
        }

        // Enable indicator auto-hide timeout
        set useindautohid(useindautohid) {
            this.enableAutoHide = useindautohid;
        }

        set inputindhid(inputindhid) {
            this.hideTime = inputindhid;
        }

        _bindSettings() {
            for (const [key, prop] of [
                [Fields.INPUTINDTOG, 'inputindtog'],
                [Fields.INPUTINDASCII, 'inputindASCII'],
                [Fields.INPUTINDSINGLE, 'inputindsingle'],
                [Fields.INPUTINDRIGC, 'inputindrigc'],
                [Fields.INPUTINDSCROLL, 'inputindscroll'],
                [Fields.INPUTINDANIM, 'inputindanim'],
                [Fields.INPUTINDUSEF, 'inputindusef'],
                [Fields.INPUTINDCUSTOMFONT, 'fontname'],
                [Fields.USEINPUTINDLCLK, 'useinputindlclk'],
                [Fields.INPUTINDLCLICK, 'inputindlclick'],
                [Fields.USEINDOPACITY, 'useindopacity'],
                [Fields.INDOPACITY, 'indopacity'],
                [Fields.USEINDSHOWD, 'useindshowd'],
                [Fields.INPUTINDSHOW, 'inputindshow'],
                [Fields.USEINDAUTOHID, 'useindautohid'],
                [Fields.INPUTINDHID, 'inputindhid'],
            ])
                gsettings.bind(key, this, prop, Gio.SettingsBindFlags.GET);
        }

        _destroy_indicator() {
            this._closeIndicator(BoxPointer.PopupAnimation.NONE);
            this._destroy_lclick();
            if (this._scrollController) {
                if (this._scrollControllerID) {
                    this._scrollController.disconnect(this._scrollControllerID);
                    this._scrollControllerID = 0;
                }
                this.remove_action(this._scrollController);
                this._scrollController = null;
            }
            if (this._buttonRightPressID)
                (this.disconnect(this._buttonRightPressID),
                    (this._buttonRightPressID = 0));
            if (this._themeContextChangedID && this._themeContext) {
                this._themeContext.disconnect(this._themeContextChangedID);
                this._themeContextChangedID = 0;
                this._themeContext = null;
            }
            this._disconnectPanelService(true);
            for (const [obj, id] of this._signals) obj.disconnect(id);
            this._signals = [];
            this._clearSource(
                '_focusOutId',
                '_cursorLostId',
                '_focusFallbackId',
                '_candidateIdleId'
            );
        }

        destroy() {
            this._destroy_indicator();
            // Hide synchronously before actor disposal so BoxPointer restores
            // compositor unredirection across both GS <= 50 and GS 51+.
            this.hide();
            // _dummyCursor is parented to inputPanelGroup/uiGroup rather than
            // to this actor, so it has to be destroyed explicitly.
            if (this._dummyCursor)
                (this._dummyCursor.destroy(), (this._dummyCursor = null));
            // Drops the indicator from its parent container; children such as
            // _inputIndicatorLabel are destroyed along with it.
            super.destroy();
        }
    }
);

/* Theme */
const IBusThemeManager = GObject.registerClass(
    {
        Properties: {
            theme: GObject.param_spec_string(
                'theme',
                'theme',
                'theme',
                '',
                GObject.ParamFlags.WRITABLE
            ),
            themeDark: GObject.param_spec_string(
                'themedark',
                'themedark',
                'themeDark',
                '',
                GObject.ParamFlags.WRITABLE
            ),
            night: GObject.ParamSpec.boolean(
                'night',
                'night',
                'night',
                GObject.ParamFlags.READWRITE,
                false
            ),
        },
    },
    class _IBusThemeManager extends GObject.Object {
        constructor() {
            super();
            this._prevCssStylesheet = null;
            this._atNight = false;
            ngsettings.bind(
                System.LIGHT,
                this,
                'night',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.CUSTOMTHEME,
                this,
                'theme',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.CUSTOMTHEMENIGHT,
                this,
                'themedark',
                Gio.SettingsBindFlags.GET
            );
            this._buildWidgets();
        }

        _buildWidgets() {
            this._proxy = new ColorProxy(
                Gio.DBus.session,
                System.BUS_NAME,
                System.OBJECT_PATH,
                (proxy, error) => {
                    if (!error) {
                        this._onProxyChanged();
                        this._proxy.connect(
                            System.PROPERTY,
                            this._onProxyChanged.bind(this)
                        );
                    }
                }
            );
        }

        _onProxyChanged() {
            this._light = this._proxy.NightLightActive;
            this._changeTheme();
        }

        set night(night) {
            this._night = night;
            this._changeTheme();
        }

        set theme(theme) {
            this._stylesheet = theme;
            this._changeTheme();
        }

        set themedark(themedark) {
            this._stylesheetNight = themedark;
            this._changeTheme();
        }

        destroy() {
            this._changeTheme(false);
            if (this._themeContextChangedID)
                (St.ThemeContext.get_for_stage(global.stage).disconnect(
                    this._themeContextChangedID
                ),
                    (this._themeContextChangedID = 0));
            delete this._proxy;
        }

        loadTheme(newStylesheet) {
            let themeContext = St.ThemeContext.get_for_stage(global.stage);
            let theme = themeContext.get_theme();

            if (this._prevCssStylesheet)
                theme.unload_stylesheet(
                    Gio.File.new_for_path(this._prevCssStylesheet)
                );

            if (newStylesheet) {
                let file = Gio.File.new_for_path(newStylesheet);
                this._styleSheetMonitor = file.monitor_file(
                    Gio.FileMonitorFlags.NONE,
                    null
                );
                this._styleSheetMonitorID = this._styleSheetMonitor.connect(
                    'changed',
                    this._changeTheme.bind(this)
                );
                if (file.query_exists(null)) theme.load_stylesheet(file);
            }

            themeContext.set_theme(theme);
        }

        // Load stylesheet
        _changeTheme(toEnable = true) {
            this._atNight = this._night && this._light;
            let enabled = gsettings.get_boolean(Fields.ENABLECUSTOMTHEME);
            let enabledNight = gsettings.get_boolean(
                Fields.ENABLECUSTOMTHEMENIGHT
            );

            if (this._styleSheetMonitorID) {
                (this._styleSheetMonitor.disconnect(this._styleSheetMonitorID),
                    (this._styleSheetMonitorID = 0));
                this._styleSheetMonitor.cancel();
            }

            if (
                this._stylesheet &&
                enabled &&
                toEnable &&
                (!this._atNight || !enabledNight)
            ) {
                console.log(
                    _('loading light user theme for IBus:') + this._stylesheet
                );
                this.loadTheme(this._stylesheet);
                this._prevCssStylesheet = this._stylesheet;
            } else if (
                this._stylesheetNight &&
                enabledNight &&
                toEnable &&
                (this._atNight || !enabled)
            ) {
                console.log(
                    _('loading dark user theme for IBus:') +
                        this._stylesheetNight
                );
                this.loadTheme(this._stylesheetNight);
                this._prevCssStylesheet = this._stylesheetNight;
            } else {
                console.log(_('loading default theme for IBus'));
                this.loadTheme();
                this._prevCssStylesheet = '';
            }
        }
    }
);

/* Background */
const IBusBGSetting = GObject.registerClass(
    {
        Properties: {
            background: GObject.param_spec_string(
                'bg',
                'bg',
                'background',
                '',
                GObject.ParamFlags.WRITABLE
            ),
            backgroundDark: GObject.param_spec_string(
                'bgdark',
                'bgdark',
                'backgroundDark',
                '',
                GObject.ParamFlags.WRITABLE
            ),
            night: GObject.ParamSpec.boolean(
                'night',
                'night',
                'night',
                GObject.ParamFlags.READWRITE,
                false
            ),
            backgroundMode: GObject.param_spec_uint(
                'bgmode',
                'bgmode',
                'backgroundMode',
                0,
                2,
                2,
                GObject.ParamFlags.WRITABLE
            ),
            backgroundDarkMode: GObject.param_spec_uint(
                'bgdarkmode',
                'bgdarkmode',
                'backgroundDarkMode',
                0,
                2,
                2,
                GObject.ParamFlags.WRITABLE
            ),
            backgroundRepeatMode: GObject.param_spec_uint(
                'bgrepeatmode',
                'bgrepeatmode',
                'backgroundRepeatMode',
                0,
                3,
                3,
                GObject.ParamFlags.WRITABLE
            ),
            backgroundDarkRepeatMode: GObject.param_spec_uint(
                'bgdarkrepeatmode',
                'bgdarkrepeatmode',
                'backgroundDarkRepeatMode',
                0,
                3,
                3,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _IBusBGSetting extends GObject.Object {
        constructor() {
            super();
            ngsettings.bind(
                System.LIGHT,
                this,
                'night',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.CUSTOMBG,
                this,
                'bg',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.CUSTOMBGDARK,
                this,
                'bgdark',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.BGMODE,
                this,
                'bgmode',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.BGDARKMODE,
                this,
                'bgdarkmode',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.BGREPEATMODE,
                this,
                'bgrepeatmode',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.BGDARKREPEATMODE,
                this,
                'bgdarkrepeatmode',
                Gio.SettingsBindFlags.GET
            );
            this._candidateBox = CandidatePopup.bin.get_children();
            if (this._candidateBox) this._candidateBox = this._candidateBox[0];
            this._buildWidgets();
        }

        _buildWidgets() {
            this._proxy = new ColorProxy(
                Gio.DBus.session,
                System.BUS_NAME,
                System.OBJECT_PATH,
                (proxy, error) => {
                    if (!error) {
                        this._onProxyChanged();
                        this._proxy.connect(
                            System.PROPERTY,
                            this._onProxyChanged.bind(this)
                        );
                    }
                }
            );
        }

        _onProxyChanged() {
            this._light = this._proxy.NightLightActive;
            this._changeBG();
        }

        set night(night) {
            this._night = night;
            this._changeBG();
        }

        set bg(bg) {
            this._background = bg;
            this._changeBG();
        }

        set bgdark(bgdark) {
            this._backgroundDark = bgdark;
            this._changeBG();
        }

        set bgmode(bgmode) {
            this._backgroundMode = BGMODESACTIONS[BGMODES[bgmode]];
            this._changeBG();
        }

        set bgdarkmode(bgdarkmode) {
            this._backgroundDarkMode = BGMODESACTIONS[BGMODES[bgdarkmode]];
            this._changeBG();
        }

        set bgrepeatmode(bgrepeatmode) {
            this._backgroundRepeatMode = BGREPEATMODES[bgrepeatmode];
            this._changeBG();
        }

        set bgdarkrepeatmode(bgdarkrepeatmode) {
            this._backgroundDarkRepeatMode = BGREPEATMODES[bgdarkrepeatmode];
            this._changeBG();
        }

        // Load background
        _changeBG(toEnable = true) {
            this._atNight = this._night && this._light;
            let enabled = gsettings.get_boolean(Fields.USECUSTOMBG);
            let enabledNight = gsettings.get_boolean(Fields.USECUSTOMBGDARK);

            if (
                this._background &&
                enabled &&
                toEnable &&
                (!this._atNight || !enabledNight)
            ) {
                if (
                    Gio.File.new_for_path(this._background).query_exists(null)
                ) {
                    this._bgPic = this._background;
                    this._bgMode = this._backgroundMode;
                    this._bgRepeatMode = this._backgroundRepeatMode;
                } else this._bgPic = '';
            } else if (
                this._backgroundDark &&
                enabledNight &&
                toEnable &&
                (this._atNight || !enabled)
            ) {
                if (
                    Gio.File.new_for_path(this._backgroundDark).query_exists(
                        null
                    )
                ) {
                    this._bgPic = this._backgroundDark;
                    this._bgMode = this._backgroundDarkMode;
                    this._bgRepeatMode = this._backgroundDarkRepeatMode;
                } else this._bgPic = '';
            } else {
                this._bgPic = '';
            }
            if (this._candidateBox) {
                if (this._bgPic) {
                    console.log(
                        _('loading background for IBus:') + this._bgPic
                    );
                    this._candidateBox.set_style(
                        'background: url("%s"); background-repeat: %s; background-size: %s; box-shadow: none;'.format(
                            this._bgPic,
                            this._bgRepeatMode,
                            this._bgMode
                        )
                    );
                    this._candidateBox.add_style_class_name(
                        'candidate-popup-content'
                    );
                } else {
                    console.log(_('remove custom background for IBus'));
                    this._candidateBox.set_style('');
                }
            }
        }

        destroy() {
            this._changeBG(false);
            if (this._candidateBox) delete this._candidateBox;
            delete this._proxy;
        }
    }
);

const Extensions = GObject.registerClass(
    {
        Properties: {
            font: GObject.param_spec_boolean(
                'font',
                'font',
                'font',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            opacity: GObject.param_spec_boolean(
                'opacity',
                'opacity',
                'opacity',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            bg: GObject.param_spec_boolean(
                'bg',
                'bg',
                'bg',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            bgdark: GObject.param_spec_boolean(
                'bgdark',
                'bgdark',
                'bgdark',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            input: GObject.param_spec_boolean(
                'input',
                'input',
                'input',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            orien: GObject.param_spec_boolean(
                'orien',
                'orien',
                'orien',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            theme: GObject.param_spec_boolean(
                'theme',
                'theme',
                'theme',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            themenight: GObject.param_spec_boolean(
                'themenight',
                'themenight',
                'themenight',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            menuibusemoji: GObject.param_spec_boolean(
                'menuibusemoji',
                'menuibusemoji',
                'menuibusemoji',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            menuextpref: GObject.param_spec_boolean(
                'menuextpref',
                'menuextpref',
                'menuextpref',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            menuibuspref: GObject.param_spec_boolean(
                'menuibuspref',
                'menuibuspref',
                'menuibuspref',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            menuibusver: GObject.param_spec_boolean(
                'menuibusver',
                'menuibusver',
                'menuibusver',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            menuibusrest: GObject.param_spec_boolean(
                'menuibusrest',
                'menuibusrest',
                'menuibusrest',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            menuibusexit: GObject.param_spec_boolean(
                'menuibusexit',
                'menuibusexit',
                'menuibusexit',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            ibusresttime: GObject.param_spec_string(
                'ibusresttime',
                'ibusresttime',
                'ibusresttime',
                '',
                GObject.ParamFlags.WRITABLE
            ),
            useinputind: GObject.param_spec_boolean(
                'useinputind',
                'useinputind',
                'useinputind',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            animation: GObject.param_spec_boolean(
                'animation',
                'animation',
                'animation',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            reposition: GObject.param_spec_boolean(
                'reposition',
                'reposition',
                'reposition',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            fiximelist: GObject.param_spec_boolean(
                'fiximelist',
                'fiximelist',
                'fiximelist',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            usetray: GObject.param_spec_boolean(
                'usetray',
                'usetray',
                'usetray',
                true,
                GObject.ParamFlags.WRITABLE
            ),
            usetraysswitch: GObject.param_spec_boolean(
                'usetraysswitch',
                'usetraysswitch',
                'usetraysswitch',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            usecandrightswitch: GObject.param_spec_boolean(
                'usecandrightswitch',
                'usecandrightswitch',
                'usecandrightswitch',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            usecandstill: GObject.param_spec_boolean(
                'usecandstill',
                'usecandstill',
                'usecandstill',
                false,
                GObject.ParamFlags.WRITABLE
            ),
            usebuttons: GObject.param_spec_boolean(
                'usebuttons',
                'usebuttons',
                'usebuttons',
                true,
                GObject.ParamFlags.WRITABLE
            ),
            usescroll: GObject.param_spec_boolean(
                'usescroll',
                'usescroll',
                'usescroll',
                false,
                GObject.ParamFlags.WRITABLE
            ),
        },
    },
    class _Extensions extends GObject.Object {
        constructor() {
            super();
            this._bindSettings();
        }

        _bindSettings() {
            gsettings.bind(
                Fields.AUTOSWITCH,
                this,
                'input',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USECUSTOMFONT,
                this,
                'font',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USECANDOPACITY,
                this,
                'opacity',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USECUSTOMBG,
                this,
                'bg',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USECUSTOMBGDARK,
                this,
                'bgdark',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.ENABLEORIEN,
                this,
                'orien',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.ENABLECUSTOMTHEME,
                this,
                'theme',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.ENABLECUSTOMTHEMENIGHT,
                this,
                'themenight',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.MENUIBUSEMOJI,
                this,
                'menuibusemoji',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.MENUEXTPREF,
                this,
                'menuextpref',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.MENUIBUSPREF,
                this,
                'menuibuspref',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.MENUIBUSVER,
                this,
                'menuibusver',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.MENUIBUSREST,
                this,
                'menuibusrest',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.MENUIBUSEXIT,
                this,
                'menuibusexit',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.IBUSRESTTIME,
                this,
                'ibusresttime',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USEINPUTIND,
                this,
                'useinputind',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USECANDANIM,
                this,
                'animation',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USEREPOSITION,
                this,
                'reposition',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.FIXIMELIST,
                this,
                'fiximelist',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USETRAY,
                this,
                'usetray',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USETRAYSSWITCH,
                this,
                'usetraysswitch',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USECANDRIGHTSWITCH,
                this,
                'usecandrightswitch',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USECANDSTILL,
                this,
                'usecandstill',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USEBUTTONS,
                this,
                'usebuttons',
                Gio.SettingsBindFlags.GET
            );
            gsettings.bind(
                Fields.USESCROLL,
                this,
                'usescroll',
                Gio.SettingsBindFlags.GET
            );
            this._useFontChangeID = IBusSettings.connect(
                `changed::${Fields.USECUSTOMFONT}`,
                () => {
                    let value = IBusSettings.get_boolean(Fields.USECUSTOMFONT);
                    gsettings.set_boolean(Fields.USECUSTOMFONT, value);
                }
            );
            this._useTrayChangeID = IBusSettings.connect(
                `changed::show-icon-on-systray`,
                () => {
                    let value = IBusSettings.get_boolean(
                        'show-icon-on-systray'
                    );
                    gsettings.set_boolean(Fields.USETRAY, value);
                }
            );
        }

        set input(input) {
            if (input) {
                if (this._input) return;
                this._input = new IBusAutoSwitch();
            } else {
                if (!this._input) return;
                this._input.destroy();
                delete this._input;
            }
        }

        set font(font) {
            if (font) {
                if (this._font) return;
                this._font = new IBusFontSetting();
            } else {
                if (!this._font) return;
                this._font.destroy();
                delete this._font;
            }
        }

        set opacity(opacity) {
            if (opacity) {
                if (this._opacity) return;
                this._opacity = new IBusOpacity();
            } else {
                if (!this._opacity) return;
                this._opacity.destroy();
                delete this._opacity;
            }
        }

        set bg(bg) {
            this._bgLight = bg;
            if (bg) {
                if (this._bg) this._bg._changeBG();
                else this._bg = new IBusBGSetting();
            } else {
                if (!this._bg) return;
                if (!this._bgDark && !this._bgLight) {
                    this._bg.destroy();
                    delete this._bg;
                } else {
                    this._bg._changeBG();
                }
            }
        }

        set bgdark(bg) {
            this._bgDark = bg;
            if (bg) {
                if (this._bg) this._bg._changeBG();
                else this._bg = new IBusBGSetting();
            } else {
                if (!this._bg) return;
                if (!this._bgDark && !this._bgLight) {
                    this._bg.destroy();
                    delete this._bg;
                } else {
                    this._bg._changeBG();
                }
            }
        }

        set orien(orien) {
            if (orien) {
                if (this._orien) return;
                this._orien = new IBusOrientation();
            } else {
                if (!this._orien) return;
                this._orien.destroy();
                delete this._orien;
            }
        }

        set theme(theme) {
            this._themeLight = theme;
            if (theme) {
                if (this._theme) this._theme._changeTheme();
                else this._theme = new IBusThemeManager();
            } else {
                if (!this._theme) return;
                if (!this._themeDark && !this._themeLight) {
                    this._theme.destroy();
                    delete this._theme;
                } else {
                    this._theme._changeTheme();
                }
            }
        }

        set themenight(theme) {
            this._themeDark = theme;
            if (theme) {
                if (this._theme) this._theme._changeTheme();
                else this._theme = new IBusThemeManager();
            } else {
                if (!this._theme) return;
                if (!this._themeDark && !this._themeLight) {
                    this._theme.destroy();
                    delete this._theme;
                } else {
                    this._theme._changeTheme();
                }
            }
        }

        set useinputind(useinputind) {
            if (useinputind) {
                if (this._useinputind) return;
                this._useinputind = new IBusInputSourceIndicator();
            } else {
                if (!this._useinputind) return;
                this._useinputind.destroy();
                delete this._useinputind;
            }
        }

        set animation(animation) {
            if (animation) {
                if (this._animation) return;
                this._animation = new IBusAnimation();
            } else {
                if (!this._animation) return;
                this._animation.destroy();
                delete this._animation;
            }
        }

        set usescroll(usescroll) {
            if (usescroll) {
                if (this._usescroll) return;
                this._usescroll = new IBusScroll();
            } else {
                if (!this._usescroll) return;
                this._usescroll.destroy();
                delete this._usescroll;
            }
        }

        set reposition(reposition) {
            if (reposition) {
                if (this._reposition) return;
                this._reposition = new IBusReposition();
            } else {
                if (!this._reposition) return;
                this._reposition.destroy();
                delete this._reposition;
            }
        }

        set fiximelist(fiximelist) {
            if (fiximelist) {
                if (this._fiximelist) return;
                this._fiximelist = new IBusFixIMEList();
            } else {
                if (!this._fiximelist) return;
                this._fiximelist.destroy();
                delete this._fiximelist;
            }
        }

        set usetraysswitch(usetraysswitch) {
            if (usetraysswitch) {
                if (this._usetraysswitch) return;
                this._usetraysswitch = new IBusTrayClickSwitch();
            } else {
                if (!this._usetraysswitch) return;
                this._usetraysswitch.destroy();
                delete this._usetraysswitch;
            }
        }

        set usecandrightswitch(usecandrightswitch) {
            if (usecandrightswitch) {
                if (this._usecandrightswitch) return;
                this._usecandrightswitch = new IBusClickSwitch();
            } else {
                if (!this._usecandrightswitch) return;
                this._usecandrightswitch.destroy();
                delete this._usecandrightswitch;
            }
        }

        set usecandstill(usecandstill) {
            if (usecandstill) {
                if (this._usecandstill) return;
                this._usecandstill = new IBusNotFollowCaret();
            } else {
                if (!this._usecandstill) return;
                this._usecandstill.destroy();
                delete this._usecandstill;
            }
        }

        /* General */
        // Candidate box page buttons
        set usebuttons(usebuttons) {
            const width = usebuttons ? -1 : 0;
            const height = width;
            CandidateArea._buttonBox.set_size(width, height);
            CandidateArea._previousButton.visible = usebuttons;
            CandidateArea._nextButton.visible = usebuttons;
        }

        /* Tray */
        // Start/Restart IBus
        set ibusresttime(ibusresttime) {
            if (this._not_extension_first_start) {
                IBusManager.restartDaemon();
                if (IBusManager._ibusSystemdServiceExists)
                    IBusManager._ibusSystemdServiceExists().then(result => {
                        if (result)
                            Shell.util_stop_systemd_unit(
                                IBUS_SYSTEMD_SERVICE,
                                'fail',
                                null
                            ).then(() => {
                                Shell.util_start_systemd_unit(
                                    IBUS_SYSTEMD_SERVICE,
                                    'replace',
                                    null
                                );
                            });
                    });
                let title = _('Starting / Restarting IBus...');
                let source = new MessageTray.Source({
                    title,
                    iconName: 'dialog-information',
                });
                Main.messageTray.add(source);
                let notification = new MessageTray.Notification({
                    source,
                    title,
                    datetime: GLib.DateTime.new_from_unix_local(
                        parseInt(ibusresttime)
                    ),
                });
                source.addNotification(notification);
            }
            this._not_extension_first_start = true;
        }

        // Show IBus tray icon
        set usetray(usetray) {
            const indicator = _getInputSourceIndicator();
            if (indicator?.container) indicator.container.visible = usetray;
        }

        _setMenuItem(prop, enabled, label, callback) {
            if (enabled) {
                if (this[prop]) return;
                const indicator = _getInputSourceIndicator();
                if (!indicator?.menu) return;
                const item = indicator.menu.addAction(
                    label,
                    callback.bind(indicator)
                );
                item.connect('destroy', () => {
                    if (this[prop] === item) delete this[prop];
                });
                this[prop] = item;
            } else if (this[prop]) {
                const item = this[prop];
                delete this[prop];
                item.destroy();
            }
        }

        // Add Additional Menu Entries
        // Copying Emoji
        set menuibusemoji(menuibusemoji) {
            this._setMenuItem(
                '_menuibusemoji',
                menuibusemoji,
                _('Copy Emoji'),
                this._MenuIBusEmoji
            );
        }

        _MenuIBusEmoji() {
            Main.overview.hide();
            Util.spawn(['ibus', 'emoji']);
        }

        // This Extension's Preferences
        set menuextpref(menuextpref) {
            this._setMenuItem(
                '_menuextpref',
                menuextpref,
                _('Customize IBus'),
                this._MenuExtPref
            );
        }

        _MenuExtPref() {
            Main.overview.hide();
            Me.openPreferences();
        }

        // IBus Preferences
        set menuibuspref(menuibuspref) {
            this._setMenuItem(
                '_menuibuspref',
                menuibuspref,
                _('IBus Preferences'),
                this._menuIBusPref
            );
        }

        _menuIBusPref() {
            Main.overview.hide();
            Util.spawn(['ibus-setup']);
        }

        // IBus Version
        set menuibusver(menuibusver) {
            this._setMenuItem(
                '_menuibusver',
                menuibusver,
                _('IBus Version'),
                this._MenuIBusVer
            );
        }

        _MenuIBusVer() {
            Main.overview.hide();
            let title = _('IBus Version');
            let source = new MessageTray.Source({
                title,
                iconName: 'dialog-information',
            });
            Main.messageTray.add(source);
            let notification = new MessageTray.Notification({
                source,
                title,
                body:
                    'v' +
                    IBus.MAJOR_VERSION +
                    '.' +
                    IBus.MINOR_VERSION +
                    '.' +
                    IBus.MICRO_VERSION,
                datetime: GLib.DateTime.new_now_local(),
            });
            source.addNotification(notification);
        }

        // Restarting IBus
        set menuibusrest(menuibusrest) {
            this._setMenuItem(
                '_menuibusrest',
                menuibusrest,
                _('Restart'),
                this._MenuIBusRest
            );
        }

        _MenuIBusRest() {
            Main.overview.hide();
            IBusManager.restartDaemon();
            if (IBusManager._ibusSystemdServiceExists)
                IBusManager._ibusSystemdServiceExists().then(result => {
                    if (result)
                        Shell.util_stop_systemd_unit(
                            IBUS_SYSTEMD_SERVICE,
                            'fail',
                            null
                        ).then(() => {
                            Shell.util_start_systemd_unit(
                                IBUS_SYSTEMD_SERVICE,
                                'replace',
                                null
                            );
                        });
                });
            let title = _('Restarting IBus...');
            let source = new MessageTray.Source({
                title,
                iconName: 'dialog-information',
            });
            Main.messageTray.add(source);
            let notification = new MessageTray.Notification({
                source,
                title,
                datetime: GLib.DateTime.new_now_local(),
            });
            source.addNotification(notification);
        }

        // Exiting IBus
        set menuibusexit(menuibusexit) {
            this._setMenuItem(
                '_menuibusexit',
                menuibusexit,
                _('Quit'),
                this._MenuIBusExit
            );
        }

        _MenuIBusExit() {
            Main.overview.hide();
            Util.spawn(['ibus', 'exit']);
            let title = _('Exiting IBus...');
            let source = new MessageTray.Source({
                title,
                iconName: 'dialog-information',
            });
            Main.messageTray.add(source);
            let notification = new MessageTray.Notification({
                source,
                title,
                datetime: GLib.DateTime.new_now_local(),
            });
            source.addNotification(notification);
        }

        destroy() {
            this.bg = false;
            this.bgdark = false;
            this.font = false;
            this.opacity = false;
            this.input = false;
            this.orien = false;
            this.theme = false;
            this.themenight = false;
            this.useinputind = false;
            this.animation = false;
            this.usescroll = false;
            this.reposition = false;
            this.fiximelist = false;
            this.usetray = true;
            this.usebuttons = true;
            this.usetraysswitch = false;
            this.usecandrightswitch = false;
            this.usecandstill = false;
            this.menuibusemoji = false;
            this.menuextpref = false;
            this.menuibuspref = false;
            this.menuibusver = false;
            this.menuibusrest = false;
            this.menuibusexit = false;
            this._not_extension_first_start = false;
            if (this._useFontChangeID)
                (IBusSettings.disconnect(this._useFontChangeID),
                    (this._useFontChangeID = 0));
            if (this._useTrayChangeID)
                (IBusSettings.disconnect(this._useTrayChangeID),
                    (this._useTrayChangeID = 0));
        }
    }
);

export default class CustomizeIBusExtension extends Extension {
    /**
     * This class is constructed once when your extension is loaded, not
     * enabled. This is a good time to setup translations or anything else you
     * only do once.
     *
     * You MUST NOT make any changes to GNOME Shell, connect any signals or add
     * any event sources here.
     *
     * @param {ExtensionMeta} metadata - An extension meta object
     */
    constructor(metadata) {
        super(metadata);
    }

    updateIgnoreModes() {
        IgnoreModes = [];
        for (let i in InputSourceManager.inputSources) {
            IgnoreModes.push(InputSourceManager.inputSources[i].shortName);
        }
        const keyboardManager = InputSourceManager?.keyboardManager;
        if (keyboardManager?.isExternal?.() && keyboardManager.shortName)
            IgnoreModes.push(keyboardManager.shortName);
    }

    /**
     * This function is called when your extension is enabled, which could be
     * done in GNOME Extensions, when you log in or when the screen is unlocked.
     *
     * This is when you should setup any UI for your extension, change existing
     * widgets, connect signals or modify GNOME Shell's behavior.
     */

    enable() {
        IBusSettings = new Gio.Settings({
            schema_id: 'org.freedesktop.ibus.panel',
        });
        ngsettings = new Gio.Settings({
            schema: 'org.gnome.settings-daemon.plugins.color',
        });
        gsettings = this.getSettings();
        InputSourceManager = keyboard.getInputSourceManager();
        IBusManager = IBusManagerImported.getIBusManager();
        CandidatePopup = IBusManager._candidatePopup;
        CandidateArea = IBusManager._candidatePopup._candidateArea;
        CandidateDummyCursor = IBusManager._candidatePopup._dummyCursor;
        Me = this;
        this.updateIgnoreModes();
        this._updateIgnoreModesID = InputSourceManager.connect(
            'sources-changed',
            this.updateIgnoreModes.bind(this)
        );
        this._keymapIgnoreModesID = InputSourceManager.connect(
            'keymap-changed',
            this.updateIgnoreModes.bind(this)
        );
        this._ext = new Extensions();
    }

    /**
     * This function is called when your extension is uninstalled, disabled in
     * GNOME Extensions or when the screen locks.
     *
     * Anything you created, modified or setup in enable() MUST be undone here.
     * Not doing so is the most common reason extensions are rejected in review!
     */
    disable() {
        if (this._ext) {
            this._ext.destroy();
            this._ext = null;
        }
        if (this._updateIgnoreModesID)
            (InputSourceManager.disconnect(this._updateIgnoreModesID),
                (this._updateIgnoreModesID = 0));
        if (this._keymapIgnoreModesID)
            (InputSourceManager.disconnect(this._keymapIgnoreModesID),
                (this._keymapIgnoreModesID = 0));
        IBusSettings = null;
        gsettings = null;
        ngsettings = null;
        opacityStyle = '';
        fontStyle = '';
        InputSourceManager = null;
        IBusManager = null;
        CandidatePopup = null;
        CandidateArea = null;
        CandidateDummyCursor = null;
        IgnoreModes = [];
        Me = null;
    }
}
