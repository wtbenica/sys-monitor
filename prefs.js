import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function addStringRow(group, settings, key, title, subtitle, choices) {
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(choices.map(([, label]) => label)),
    });
    const currentValue = settings.get_string(key);
    const selected = choices.findIndex(([value]) => value === currentValue);
    row.selected = selected >= 0 ? selected : 0;
    row.connect('notify::selected', () => {
        const choice = choices[row.selected];
        if (choice)
            settings.set_string(key, choice[0]);
    });
    group.add(row);
    return row;
}

// A row with a colour button for one string setting holding a #rrggbb value.
function addColorRow(group, settings, key, title, subtitle) {
    const button = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({with_alpha: false}),
        valign: Gtk.Align.CENTER,
    });
    const load = () => {
        const rgba = new Gdk.RGBA();
        if (rgba.parse(settings.get_string(key)) && !rgba.equal(button.rgba))
            button.rgba = rgba;
    };
    load();
    button.connect('notify::rgba', () => {
        const {red, green, blue} = button.rgba;
        const hex = [red, green, blue]
            .map(c => Math.round(c * 255).toString(16).padStart(2, '0'))
            .join('');
        settings.set_string(key, `#${hex}`);
    });
    settings.connect(`changed::${key}`, load);

    const row = new Adw.ActionRow({title, subtitle, activatable_widget: button});
    const reset = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        tooltip_text: _('Reset to default'),
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    reset.connect('clicked', () => settings.reset(key));
    row.add_suffix(reset);
    row.add_suffix(button);
    group.add(row);
    return row;
}

// Colour settings for one measurement: its colour, then how each panel part uses it.
function addColorGroup(page, settings, key, title, dependsOn) {
    const network = key === 'upload' || key === 'download';
    const group = new Adw.PreferencesGroup({title});
    const rows = [addColorRow(group, settings, `${key}-color`, _('Color'),
        _('Used in the popup and wherever a part below is set to this color.'))];
    const choices = [['item', _('This color')], ['gyr', _('This color, yellow, red')], ['text', _('Text color')]]
        .filter(([value]) => !network || value !== 'gyr');
    const parts = [['icon', _('Icon or label')], ['value', _('Value')],
        network || key === 'temp' ? ['graph', _('Graph')] : ['bar', _('Usage bar or graph')]];
    for (const [part, partTitle] of parts)
        rows.push(addStringRow(group, settings, `panel-${key}-${part}-color`, partTitle, null, choices));
    for (const row of rows)
        settings.bind(dependsOn, row, 'sensitive', Gio.SettingsBindFlags.GET);
    page.add(group);
}

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes).trim() : '';
    } catch {
        return '';
    }
}

// Temperature sensors as combo choices. The ids match those in extension.js.
function getSensorChoices() {
    const choices = [['auto', _('Automatic (CPU)')]];
    const names = [];
    try {
        const dir = GLib.Dir.open('/sys/class/hwmon', 0);
        let name;
        while ((name = dir.read_name()) !== null)
            names.push(name);
        dir.close();
    } catch {
        return choices;
    }
    names.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));

    const ids = new Set();
    for (const hwmon of names) {
        const path = `/sys/class/hwmon/${hwmon}`;
        const chip = readText(`${path}/name`);
        if (!chip)
            continue;
        for (let i = 1; i <= 32; i++) {
            if (!GLib.file_test(`${path}/temp${i}_input`, GLib.FileTest.EXISTS))
                continue;
            const label = readText(`${path}/temp${i}_label`) || `temp${i}`;
            let id = `${chip}:${label}`;
            for (let n = 2; ids.has(id); n++)
                id = `${chip}:${label}#${n}`;
            ids.add(id);
            choices.push([id, id.replace(':', ' – ')]);
        }
    }
    return choices;
}

function getDisplayChoices() {
    return [['icon', _('Icon')], ['text', _('Text')], ['both', _('Icon and text')]];
}

// Each row is ['switch', key, title, subtitle, null, dependsOn] or
// ['combo', key, title, subtitle, choices, dependsOn]. A row with dependsOn is
// greyed out while that boolean setting is off.
function addResourcePage(window, settings, title, iconName, rows) {
    const page = new Adw.PreferencesPage({title, icon_name: iconName});
    const group = new Adw.PreferencesGroup({
        title: _('%s Settings').replace('%s', title),
        description: _('Choose where and how this resource is displayed.'),
    });
    for (const [type, key, rowTitle, subtitle, choices, dependsOn] of rows) {
        let row;
        if (type === 'combo') {
            row = addStringRow(group, settings, key, rowTitle, subtitle, choices);
        } else {
            row = new Adw.SwitchRow({title: rowTitle, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        }
        if (dependsOn)
            settings.bind(dependsOn, row, 'sensitive', Gio.SettingsBindFlags.GET);
    }
    page.add(group);
    window.add(page);
    return page;
}

function addInfoRow(group, title, subtitle) {
    group.add(new Adw.ActionRow({title, subtitle}));
}

function addLinkRow(group, title, url, iconName) {
    const row = new Adw.ActionRow({title, activatable: true});
    row.add_prefix(new Gtk.Image({icon_name: iconName}));
    row.add_suffix(new Gtk.Image({icon_name: 'web-browser-symbolic'}));
    row.connect('activated', () => {
        try {
            if (!Gio.AppInfo.launch_default_for_uri(url, null))
                console.error(`No application could open project link: ${url}`);
        } catch (error) {
            console.error(`Failed to open project link: ${error}`);
        }
    });
    group.add(row);
}

export default class SysMonPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(720, 600);

        const globalPage = new Adw.PreferencesPage({
            title: _('Global'),
            icon_name: 'preferences-system-symbolic',
        });
        const behaviorGroup = new Adw.PreferencesGroup({
            title: _('Behavior'),
            description: _('Control panel placement, interaction behavior, and shared formatting options.'),
        });

        const intervalRow = new Adw.SpinRow({
            title: _('Refresh interval (seconds)'),
            subtitle: _('Lower values update faster and use slightly more CPU.'),
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 10,
                step_increment: 1,
            }),
        });
        settings.bind('refresh-interval', intervalRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(intervalRow);

        addStringRow(behaviorGroup, settings, 'panel-position', _('Panel Position'),
            _('Choose where the indicator appears in the panel.'),
            [['left', _('Left')], ['center', _('Center')], ['right', _('Right')]]);
        addStringRow(behaviorGroup, settings, 'display-mode', _('Display Mode'),
            _('Show on every panel provided by Dash to Panel when available; otherwise use the primary panel.'),
            [['primary', _('Primary Display Only')], ['all', _('All Displays (Dash to Panel)')]]);

        const rightClickRow = new Adw.SwitchRow({
            title: _('Open Preferences on Right-click'),
            subtitle: _('Show the preferences window when the indicator is right-clicked.'),
        });
        settings.bind('open-preferences-on-right-click', rightClickRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(rightClickRow);
        globalPage.add(behaviorGroup);

        const appearanceGroup = new Adw.PreferencesGroup({
            title: _('Appearance'),
            description: _('Adjust colors and how values are formatted in the panel and popup.'),
        });
        const monochromeRow = new Adw.SwitchRow({
            title: _('Monochrome mode'),
            subtitle: _('Use one neutral color and ignore the color settings.'),
        });
        settings.bind('monochrome-mode', monochromeRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        appearanceGroup.add(monochromeRow);

        addStringRow(appearanceGroup, settings, 'network-units', _('Network Units'),
            _('Choose how upload and download speeds are formatted.'),
            [['auto', _('Automatic')], ['kbps', _('KB/s')], ['mbps', _('MB/s')]]);
        addStringRow(appearanceGroup, settings, 'temperature-unit', _('Temperature Unit'),
            _('Choose Celsius or Fahrenheit for CPU temperature.'),
            [['celsius', _('Celsius')], ['fahrenheit', _('Fahrenheit')]]);
        globalPage.add(appearanceGroup);

        const panelGroup = new Adw.PreferencesGroup({
            title: _('Panel'),
            description: _('Choose what the panel shows. Icons, text and usage bars are set per item on its own page.'),
        });
        const readoutRow = addStringRow(panelGroup, settings, 'panel-readout', _('Readout'),
            _('What the panel shows for each measurement. Network speeds have no usage bar, so they show their value instead.'),
            [
                ['value', _('Value')],
                ['bar', _('Usage bar')],
                ['value-bar', _('Value and usage bar')],
                ['graph', _('Graph over time')],
                ['value-graph', _('Value and graph')],
            ]);
        const dividersRow = new Adw.SwitchRow({
            title: _('Show dividers'),
            subtitle: _('Draw a thin line between panel items.'),
        });
        settings.bind('panel-show-dividers', dividersRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panelGroup.add(dividersRow);
        globalPage.add(panelGroup);

        // The panel options only matter while at least one item is in the panel.
        const panelKeys = ['show-cpu', 'show-gpu', 'show-ram', 'show-swap', 'show-disk', 'show-network', 'show-temp'];
        const syncPanelRows = () => {
            const any = panelKeys.some(key => settings.get_boolean(key));
            readoutRow.sensitive = any;
            dividersRow.sensitive = any;
        };
        for (const key of panelKeys)
            settings.connect(`changed::${key}`, syncPanelRows);
        syncPanelRows();
        window.add(globalPage);

        const display = key => ['combo', `panel-${key}-display`, _('Panel display'),
            _('Show an icon, a text label, or both in the panel.'), getDisplayChoices(), `show-${key}`];

        const cpuPage = addResourcePage(window, settings, _('CPU'), 'org.gnome.SystemMonitor-symbolic', [
            ['switch', 'show-cpu', _('Panel indicator'), _('Show CPU usage in the panel.')],
            display('cpu'),
            ['switch', 'popup-show-cpu', _('Popup details'), _('Show CPU usage and history in the popup.')],
            ['switch', 'popup-show-thermal', _('Popup temperature'), _('Show CPU temperature in the popup when a sensor is available.'), null, 'popup-show-cpu'],
        ]);
        addColorGroup(cpuPage, settings, 'cpu', _('Colors'), 'show-cpu');
        const gpuPage = addResourcePage(window, settings, _('GPU'), 'video-display-symbolic', [
            ['switch', 'show-gpu', _('Panel indicator'), _('Show GPU usage in the panel when supported.')],
            display('gpu'),
            ['switch', 'popup-show-gpu', _('Popup details'), _('Show GPU load in the popup when supported.')],
        ]);
        addColorGroup(gpuPage, settings, 'gpu', _('Colors'), 'show-gpu');
        const ramPage = addResourcePage(window, settings, _('RAM'), 'computer-symbolic', [
            ['switch', 'show-ram', _('Panel indicator'), _('Show memory usage in the panel.')],
            display('ram'),
            ['switch', 'popup-show-ram', _('Popup details'), _('Show memory usage in the popup.')],
        ]);
        addColorGroup(ramPage, settings, 'ram', _('Colors'), 'show-ram');
        const swapPage = addResourcePage(window, settings, _('Swap'), 'media-floppy-symbolic', [
            ['switch', 'show-swap', _('Panel indicator'), _('Show swap usage in the panel.')],
            display('swap'),
            ['switch', 'popup-show-swap', _('Popup details'), _('Show swap usage in the popup.')],
        ]);
        addColorGroup(swapPage, settings, 'swap', _('Colors'), 'show-swap');
        const tempPage = addResourcePage(window, settings, _('Temperature'), 'temperature-symbolic', [
            ['switch', 'show-temp', _('Panel indicator'), _('Show a temperature in the panel. With yellow and red colors, it turns yellow at 70 °C and red at 85 °C.')],
            ['combo', 'temp-sensor', _('Sensor'), _('Choose which temperature to show.'), getSensorChoices(), 'show-temp'],
            display('temp'),
        ]);
        addColorGroup(tempPage, settings, 'temp', _('Colors'), 'show-temp');
        const networkPage = addResourcePage(window, settings, _('Network'), 'network-wired-symbolic', [
            ['switch', 'show-network', _('Panel indicator'), _('Show upload and download speeds in the panel.')],
            display('network'),
            ['switch', 'popup-show-network', _('Popup details'), _('Show upload and download speeds and history in the popup.')],
        ]);
        addColorGroup(networkPage, settings, 'upload', _('Upload colors'), 'show-network');
        addColorGroup(networkPage, settings, 'download', _('Download colors'), 'show-network');
        const diskPage = addResourcePage(window, settings, _('Disk'), 'drive-harddisk-symbolic', [
            ['switch', 'show-disk', _('Panel indicator'), _('Show root filesystem usage in the panel.')],
            display('disk'),
            ['switch', 'popup-show-disk', _('Popup details'), _('Show disk capacity and usage in the popup.')],
        ]);
        addColorGroup(diskPage, settings, 'disk', _('Colors'), 'show-disk');

        const metadata = this.metadata;
        const aboutPage = new Adw.PreferencesPage({
            title: _('About'),
            icon_name: 'help-about-symbolic',
        });
        const detailsGroup = new Adw.PreferencesGroup({
            title: metadata.name,
            description: metadata.description,
        });
        addInfoRow(detailsGroup, _('Version'), `v${metadata.version}`);
        addInfoRow(detailsGroup, _('Supported GNOME Shell versions'),
            metadata['shell-version'].join(', '));
        addInfoRow(detailsGroup, _('License'), 'MIT');
        aboutPage.add(detailsGroup);

        const linksGroup = new Adw.PreferencesGroup({title: _('Project links')});
        addLinkRow(linksGroup, _('GitHub repository'),
            'https://github.com/talhasiddique7/sys-monitor', 'text-x-generic-symbolic');
        addLinkRow(linksGroup, _('GNOME Extensions page'), metadata.url, 'web-browser-symbolic');
        addLinkRow(linksGroup, _('Maintainer'),
            'https://github.com/talhasiddique7', 'avatar-default-symbolic');
        aboutPage.add(linksGroup);
        window.add(aboutPage);
    }
}
