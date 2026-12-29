// ESM imports (GNOME 45+)
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
Gio._promisify(Gio.File.prototype, 'query_filesystem_info_async', 'query_filesystem_info_finish');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async', 'communicate_utf8_finish');

const SHELL_MAJOR = Number.parseInt(Config.PACKAGE_VERSION, 10);

function boxLayoutDirection(vertical) {
    if (SHELL_MAJOR >= 48) {
        return {
            orientation: vertical
                ? Clutter.Orientation.VERTICAL
                : Clutter.Orientation.HORIZONTAL,
        };
    }

    return {vertical};
}

// Minimal printf-style interpolation for translated strings (GJS has no
// String.prototype.format).
function _f(template, ...args) {
    let index = 0;
    return template.replace(/%s/g, () => String(args[index++] ?? ''));
}

// ── Helpers: read /proc files (async) ─────────────────────────────────────

async function readFileAsync(path) {
    const file = Gio.File.new_for_path(path);
    try {
        const [data] = await file.load_contents_async(null);
        return new TextDecoder().decode(data);
    } catch {
        return null;
    }
}

// CPU: returns { user, nice, system, idle, total }
let _prevCpu = null;
async function getCpuPercent() {
    const raw = await readFileAsync('/proc/stat');
    if (!raw)
        return 0;

    const line = raw.split('\n')[0]; // "cpu  N N N N N N N N N N"
    const vals = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = vals[3] + vals[4]; // idle + iowait
    const total = vals.reduce((a, b) => a + b, 0);

    if (_prevCpu === null) {
        _prevCpu = {idle, total};
        return 0;
    }

    const dIdle = idle - _prevCpu.idle;
    const dTotal = total - _prevCpu.total;
    _prevCpu = {idle, total};
    return dTotal === 0 ? 0 : Math.round((1 - dIdle / dTotal) * 100);
}

async function getMemInfo() {
    const raw = await readFileAsync('/proc/meminfo');
    if (!raw)
        return {ramPct: 0, swapPct: 0, ramUsedMB: 0, ramTotalMB: 0, swapUsedMB: 0, swapTotalMB: 0};

    const get = key => {
        const m = raw.match(new RegExp(key + ':\\s+(\\d+)'));
        return m ? parseInt(m[1]) : 0;
    };

    const total = get('MemTotal');
    const available = get('MemAvailable');
    const free = get('MemFree');
    const buffers = get('Buffers');
    const cached = get('Cached');
    const swapTotal = get('SwapTotal');
    const swapFree = get('SwapFree');
    const fallbackUsed = total - free - buffers - cached;
    const used = Math.max(0, available ? total - available : fallbackUsed);
    const swapUsed = Math.max(0, swapTotal - swapFree);

    return {
        ramPct: total ? Math.round(used / total * 100) : 0,
        swapPct: swapTotal ? Math.round(swapUsed / swapTotal * 100) : 0,
        ramUsedMB: Math.round(used / 1024),
        ramTotalMB: Math.round(total / 1024),
        swapUsedMB: Math.round(swapUsed / 1024),
        swapTotalMB: Math.round(swapTotal / 1024),
    };
}

let _diskError = null;
let _prevDiskIo = null;
async function getDiskInfo() {
    try {
        const info = await Gio.File.new_for_path('/').query_filesystem_info_async(
            'filesystem::size,filesystem::free',
            GLib.PRIORITY_DEFAULT,
            null
        );
        const totalBytes = Number(info.get_attribute_uint64('filesystem::size'));
        const freeBytes = Number(info.get_attribute_uint64('filesystem::free'));
        if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes))
            throw new Error('filesystem capacity is unavailable');

        _diskError = null;
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        const bytesPerGiB = 1024 ** 3;
        const statsRaw = await readFileAsync('/proc/diskstats');
        let sectorsRead = 0;
        let sectorsWritten = 0;
        if (statsRaw) {
            for (const line of statsRaw.trim().split('\n')) {
                const fields = line.trim().split(/\s+/);
                const name = fields[2] ?? '';
                if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(name))
                    continue;
                sectorsRead += Number(fields[5]) || 0;
                sectorsWritten += Number(fields[9]) || 0;
            }
        }
        const now = Date.now();
        const elapsed = _prevDiskIo ? (now - _prevDiskIo.time) / 1000 : 0;
        const readKBs = elapsed > 0 ? Math.max(0, Math.round((sectorsRead - _prevDiskIo.read) * 0.5 / elapsed)) : 0;
        const writeKBs = elapsed > 0 ? Math.max(0, Math.round((sectorsWritten - _prevDiskIo.written) * 0.5 / elapsed)) : 0;
        _prevDiskIo = {read: sectorsRead, written: sectorsWritten, time: now};
        return {
            diskPct: Math.round(usedBytes / totalBytes * 100),
            diskUsedGiB: usedBytes / bytesPerGiB,
            diskTotalGiB: totalBytes / bytesPerGiB,
            readKBs,
            writeKBs,
        };
    } catch (error) {
        const message = String(error);
        if (_diskError !== message) {
            console.error(`SysMon disk monitoring failed: ${message}`);
            _diskError = message;
        }
        return null;
    }
}

let _prevNet = null;
async function getNetSpeed(iface = null) {
    const raw = await readFileAsync('/proc/net/dev');
    if (!raw)
        return {upKB: 0, downKB: 0};

    let rxBytes = 0;
    let txBytes = 0;

    raw.split('\n').slice(2).forEach(line => {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 10)
            return;

        const name = parts[0].replace(':', '');
        if (name === 'lo')
            return;
        if (iface && name !== iface)
            return;

        rxBytes += parseInt(parts[1]);
        txBytes += parseInt(parts[9]);
    });

    const now = Date.now();
    if (_prevNet === null) {
        _prevNet = {rxBytes, txBytes, ts: now};
        return {upKB: 0, downKB: 0};
    }

    const dt = (now - _prevNet.ts) / 1000;
    const upKB = dt > 0 ? Math.round((txBytes - _prevNet.txBytes) / dt / 1024) : 0;
    const downKB = dt > 0 ? Math.round((rxBytes - _prevNet.rxBytes) / dt / 1024) : 0;
    _prevNet = {rxBytes, txBytes, ts: now};

    return {
        upKB: Math.max(0, upKB),
        downKB: Math.max(0, downKB),
    };
}

async function getSystemInfo() {
    const [osRaw, uptimeRaw, kernelRaw] = await Promise.all([
        readFileAsync('/etc/os-release'),
        readFileAsync('/proc/uptime'),
        readFileAsync('/proc/sys/kernel/osrelease'),
    ]);

    let osName = 'Linux';
    if (osRaw) {
        const pretty = osRaw.match(/^PRETTY_NAME=(.*)$/m);
        if (pretty)
            osName = pretty[1].replace(/^["']|["']$/g, '');
    }

    let uptime = '—';
    if (uptimeRaw) {
        const seconds = Math.floor(parseFloat(uptimeRaw.split(/\s+/)[0]) || 0);
        const days = Math.floor(seconds / 86400);
        const hours = Math.floor((seconds % 86400) / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        uptime = days > 0
            ? _f(_('%s d %s h'), days, hours)
            : hours > 0
                ? _f(_('%s h %s m'), hours, minutes)
                : _f(_('%s m'), minutes);
    }

    return {
        osName,
        kernel: kernelRaw?.trim() || '—',
        uptime,
        hostname: GLib.get_host_name()?.trim() || '—',
    };
}

// GPU: tries NVIDIA, AMD sysfs, then Intel's intel_gpu_top
let _gpuType = null; // 'nvidia' | 'amd' | 'intel' | 'none'
let _gpuPath = null;
let _gpuError = null;
let _gpuTimeoutId = 0;
let _gpuProcess = null;

function stopIntelGpuSampling() {
    if (_gpuTimeoutId) {
        GLib.source_remove(_gpuTimeoutId);
        _gpuTimeoutId = 0;
    }

    if (_gpuProcess) {
        _gpuProcess.force_exit();
        _gpuProcess = null;
    }
}

async function detectGpu() {
    _gpuPath = null;
    _gpuError = null;
    const hasNvidiaSmi = Boolean(GLib.find_program_in_path('nvidia-smi'));
    const drmBase = Gio.File.new_for_path('/sys/class/drm');
    if (!drmBase.query_exists(null)) {
        _gpuType = hasNvidiaSmi ? 'nvidia' : 'none';
        return;
    }

    let amdPath = null;
    let hasNvidiaGpu = false;
    let hasIntelGpu = false;
    try {
        const enumerator = drmBase.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const card = info.get_name();
            if (!/^card\d+$/.test(card))
                continue;

            const path = `/sys/class/drm/${card}/device/gpu_busy_percent`;
            if (!amdPath && Gio.File.new_for_path(path).query_exists(null))
                amdPath = path;

            const vendor = (await readFileAsync(`/sys/class/drm/${card}/device/vendor`))?.trim();
            if (vendor === '0x10de')
                hasNvidiaGpu = true;
            else if (vendor === '0x8086')
                hasIntelGpu = true;
        }
        enumerator.close(null);
    } catch (error) {
        console.error(`SysMon GPU detection failed: ${error}`);
    }

    if (hasNvidiaGpu && hasNvidiaSmi) {
        _gpuType = 'nvidia';
        return;
    }

    if (amdPath) {
        _gpuType = 'amd';
        _gpuPath = amdPath;
        return;
    }

    if (hasIntelGpu && GLib.find_program_in_path('intel_gpu_top')) {
        _gpuType = 'intel';
        return;
    }

    _gpuType = 'none';
}

function parseIntelGpuSample(output) {
    let sampleStart = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let utilization = null;

    for (let i = 0; i < output.length; i++) {
        const char = output[i];
        if (sampleStart < 0) {
            if (char === '{') {
                sampleStart = i;
                depth = 1;
            }
            continue;
        }

        if (inString) {
            if (escaped)
                escaped = false;
            else if (char === '\\')
                escaped = true;
            else if (char === '"')
                inString = false;
            continue;
        }
        if (char === '"') {
            inString = true;
        } else if (char === '{') {
            depth++;
        } else if (char === '}' && --depth === 0) {
            try {
                const sample = JSON.parse(output.slice(sampleStart, i + 1));
                const engineValues = Object.values(sample.engines ?? {})
                    .map(engine => Number.parseFloat(engine?.busy ?? engine))
                    .filter(Number.isFinite);
                if (engineValues.length > 0)
                    utilization = Math.max(...engineValues);
            } catch {
                // Ignore incomplete or non-sample JSON objects in the output.
            }
            sampleStart = -1;
        }
    }

    return utilization === null ? null : Math.max(0, Math.min(100, Math.round(utilization)));
}

async function getIntelGpuPercent() {
    try {
        stopIntelGpuSampling();
        const proc = Gio.Subprocess.new(
            ['intel_gpu_top', '-J', '-s', '200', '-n', '2', '-o', '-'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );
        _gpuProcess = proc;
        let timeoutId;
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            if (_gpuTimeoutId === timeoutId)
                _gpuTimeoutId = 0;
            if (_gpuProcess === proc)
                _gpuProcess = null;
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        _gpuTimeoutId = timeoutId;

        try {
            const [stdout, stderr] = await proc.communicate_utf8_async(null, null);
            const utilization = parseIntelGpuSample(stdout);
            if (utilization === null)
                throw new Error(stderr.trim() || 'intel_gpu_top returned no GPU utilization sample');
            _gpuError = null;
            return utilization;
        } finally {
            if (_gpuTimeoutId === timeoutId) {
                GLib.source_remove(timeoutId);
                _gpuTimeoutId = 0;
            }
            if (_gpuProcess === proc)
                _gpuProcess = null;
        }
    } catch (error) {
        const message = error.message || String(error);
        if (_gpuError !== message)
            console.error(`SysMon Intel GPU sampling failed: ${message}`);
        _gpuError = message;
        return null;
    }
}

async function getGpuPercent() {
    if (_gpuType === 'amd') {
        const v = await readFileAsync(_gpuPath);
        return v ? parseInt(v.trim()) : 0;
    }

    if (_gpuType === 'intel')
        return getIntelGpuPercent();

    if (_gpuType === 'nvidia') {
        try {
            const proc = Gio.Subprocess.new(
                ['nvidia-smi', '--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'],
                Gio.SubprocessFlags.STDOUT_PIPE
            );
            const [stdout] = await proc.communicate_utf8_async(null, null);
            return parseInt(stdout.trim()) || 0;
        } catch {
            return 0;
        }
    }

    return 0;
}

// CPU temperature via sysfs (hwmon or thermal zones)
let _cpuTempPath = null;

const CPU_HWMON_NAMES = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal'];
const CPU_THERMAL_TYPES = ['x86_pkg_temp', 'TCPU', 'acpitz'];

async function discoverCpuTempSensor() {
    _cpuTempPath = null;

    try {
        const hwmonBase = Gio.File.new_for_path('/sys/class/hwmon');
        const enumerator = hwmonBase.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const hwmon = info.get_name();
            const name = (await readFileAsync(`/sys/class/hwmon/${hwmon}/name`))?.trim();
            if (!name || !CPU_HWMON_NAMES.includes(name))
                continue;

            const hwmonPath = `/sys/class/hwmon/${hwmon}`;
            const pkgTemp = await _findHwmonPackageTemp(hwmonPath);
            if (pkgTemp) {
                _cpuTempPath = pkgTemp;
                enumerator.close(null);
                return;
            }
        }
        enumerator.close(null);
    } catch {
        // hwmon unavailable
    }

    try {
        const thermalBase = Gio.File.new_for_path('/sys/class/thermal');
        const enumerator = thermalBase.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const zone = info.get_name();
            const type = (await readFileAsync(`/sys/class/thermal/${zone}/type`))?.trim();
            if (!type || !CPU_THERMAL_TYPES.includes(type))
                continue;

            const tempFile = `/sys/class/thermal/${zone}/temp`;
            if (Gio.File.new_for_path(tempFile).query_exists(null)) {
                _cpuTempPath = tempFile;
                enumerator.close(null);
                return;
            }
        }
        enumerator.close(null);
    } catch {
        // thermal zones unavailable
    }
}

async function _findHwmonPackageTemp(hwmonPath) {
    for (let i = 1; i <= 32; i++) {
        const labelPath = `${hwmonPath}/temp${i}_label`;
        const inputPath = `${hwmonPath}/temp${i}_input`;
        const label = (await readFileAsync(labelPath))?.trim() ?? '';
        if (!Gio.File.new_for_path(inputPath).query_exists(null))
            continue;
        if (/package/i.test(label))
            return inputPath;
    }

    const fallback = `${hwmonPath}/temp1_input`;
    return Gio.File.new_for_path(fallback).query_exists(null) ? fallback : null;
}

// All hwmon temperature sensors, keyed by "chip:label" so a choice survives
// reboots (hwmon numbers do not). prefs.js builds the same ids.
let _sensorPaths = new Map();

async function discoverSensors() {
    const paths = new Map();
    try {
        const base = Gio.File.new_for_path('/sys/class/hwmon');
        const enumerator = base.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const names = [];
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            names.push(info.get_name());
        enumerator.close(null);
        names.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));

        for (const hwmon of names) {
            const dir = `/sys/class/hwmon/${hwmon}`;
            const chip = (await readFileAsync(`${dir}/name`))?.trim();
            if (!chip)
                continue;
            for (let i = 1; i <= 32; i++) {
                const input = `${dir}/temp${i}_input`;
                if (!Gio.File.new_for_path(input).query_exists(null))
                    continue;
                const label = (await readFileAsync(`${dir}/temp${i}_label`))?.trim() || `temp${i}`;
                let id = `${chip}:${label}`;
                for (let n = 2; paths.has(id); n++)
                    id = `${chip}:${label}#${n}`;
                paths.set(id, input);
            }
        }
    } catch {
        // hwmon unavailable
    }
    _sensorPaths = paths;
}

async function getCpuTemperature() {
    return readTemperature(_cpuTempPath);
}

async function readTemperature(path) {
    if (!path)
        return null;

    const raw = await readFileAsync(path);
    if (!raw)
        return null;

    const milliC = parseInt(raw.trim(), 10);
    if (!Number.isFinite(milliC) || milliC <= 0)
        return null;

    return Math.round(milliC / 1000);
}

// ── Colors ─────────────────────────────────────────────────────────────────

// A null colour means the item's own colour.
const THRESHOLD_STATES = [
    {max: 59, color: null},
    {max: 79, color: '#f4b24d'},
    {max: 100, color: '#ff6b6b'},
];
// Temperatures in Celsius at which the temperature item turns yellow and red.
const TEMP_WARNING_C = 70;
const TEMP_CRITICAL_C = 85;
const MONOCHROME_DARK_COLOR = '#deddda';
const MONOCHROME_LIGHT_COLOR = '#3d3846';

// Main.getStyleVariant() is GNOME 46+; 45 has no light shell style
function getMonochromeColor() {
    if (SHELL_MAJOR >= 46 && Main.getStyleVariant() === 'light')
        return MONOCHROME_LIGHT_COLOR;
    return MONOCHROME_DARK_COLOR;
}

function getThresholdColor(pct) {
    const currentPct = Math.max(0, Math.min(100, pct ?? 0));
    return (THRESHOLD_STATES.find(state => currentPct <= state.max) ?? THRESHOLD_STATES[2]).color;
}

// ── Icons and labels ───────────────────────────────────────────────────────

const THEME_ICON_FALLBACK = {
    cpu: 'computer-symbolic',
    ram: 'computer-symbolic',
    swap: 'drive-harddisk-symbolic',
    gpu: 'video-display-symbolic',
    disk: 'drive-harddisk-symbolic',
    network: 'network-wired-symbolic',
    temp: 'temperature-symbolic',
    upload: 'go-up-symbolic',
    download: 'go-down-symbolic',
};

function makeIcon(ext, iconName, styleClass, size = 16) {
    const icon = new St.Icon({
        style_class: styleClass,
        icon_size: size,
        y_align: Clutter.ActorAlign.CENTER,
    });

    if (ext.path) {
        const file = Gio.File.new_for_path(
            GLib.build_filenamev([ext.path, 'icons', `${iconName}-symbolic.svg`])
        );
        if (file.query_exists(null)) {
            icon.gicon = new Gio.FileIcon({file});
            return icon;
        }
    }

    icon.icon_name = THEME_ICON_FALLBACK[iconName] ?? 'computer-symbolic';
    return icon;
}

// Never shorten text with an ellipsis; let the container grow instead.
function noEllipsis(label) {
    label.clutter_text.set_ellipsize(Pango.EllipsizeMode.NONE);
    return label;
}

// Size panel icons from the label's rendered line height. Themes such as
// OpenBar restyle panel labels, and the line height is in the same logical
// pixels as icon sizes, so it needs no font or display-scale conversion. The
// icon artwork sits well inside its box (the RAM chip is only 9 of 24 units
// tall), so the box has to be larger than the line height for the glyph to
// look text-sized.
// Icons are as tall as a line of text, so icon and text items line up the same.
const PANEL_ICON_TO_LINE_RATIO = 1;

const PANEL_ITEMS = {
    cpu: {setting: 'cpu', icon: 'cpu', bar: true},
    ram: {setting: 'ram', icon: 'ram', bar: true},
    swap: {setting: 'swap', icon: 'swap', bar: true},
    gpu: {setting: 'gpu', icon: 'gpu', bar: true},
    disk: {setting: 'disk', icon: 'disk', bar: true},
    upload: {setting: 'network', icon: 'upload', bar: false},
    download: {setting: 'network', icon: 'download', bar: false},
    temp: {setting: 'temp', icon: 'temp', bar: false, fixedScale: true},
};
const PANEL_ORDER = ['cpu', 'temp', 'ram', 'swap', 'gpu', 'disk', 'upload', 'download'];

function getPanelLabel(key) {
    return {
        cpu: _('CPU'),
        ram: _('RAM'),
        swap: _('Swap'),
        gpu: _('GPU'),
        disk: _('Disk'),
        upload: _('UP'),
        download: _('DOWN'),
        temp: _('TEMP'),
    }[key];
}

// Settings that change what the indicator shows.
const INDICATOR_SETTINGS = [
    'monochrome-mode', 'panel-readout',
    ...['cpu', 'gpu', 'ram', 'swap', 'disk'].flatMap(key => [
        `${key}-color`, `panel-${key}-icon-color`, `panel-${key}-value-color`, `panel-${key}-bar-color`,
    ]),
    ...['upload', 'download'].flatMap(key => [
        `${key}-color`, `panel-${key}-icon-color`, `panel-${key}-value-color`, `panel-${key}-graph-color`,
    ]),
    'show-temp', 'temp-sensor', 'panel-temp-display', 'temp-color',
    'panel-temp-icon-color', 'panel-temp-value-color', 'panel-temp-graph-color', 'panel-show-dividers',
    'network-units', 'temperature-unit',
    'show-cpu', 'show-gpu', 'show-ram', 'show-swap', 'show-disk', 'show-network',
    'popup-show-cpu', 'popup-show-thermal', 'popup-show-ram', 'popup-show-gpu',
    'popup-show-swap', 'popup-show-disk', 'popup-show-network',
    'panel-cpu-display', 'panel-gpu-display', 'panel-ram-display', 'panel-swap-display',
    'panel-disk-display', 'panel-network-display',
];

// ── Charts and usage bars ──────────────────────────────────────────────────

const CHART_POINTS = 28;
const PANEL_GRAPH_POINTS = 30;

function rgbaFromHex(hex, alpha = 1) {
    const clean = hex.replace('#', '');
    return [
        parseInt(clean.slice(0, 2), 16) / 255,
        parseInt(clean.slice(2, 4), 16) / 255,
        parseInt(clean.slice(4, 6), 16) / 255,
        alpha,
    ];
}

function pushChartHistory(canvas, value) {
    canvas._history.push(Math.max(0, value ?? 0));
    while (canvas._history.length > canvas._maxPoints)
        canvas._history.shift();
    canvas.queue_repaint();
}

// A thin usage bar drawn at whatever width it is given.
function makeUsageBar(height, inline = false) {
    const bar = new St.DrawingArea(inline
        ? {height, y_align: Clutter.ActorAlign.CENTER}
        : {height, x_expand: true, x_align: Clutter.ActorAlign.FILL});
    bar._value = 0;
    bar._color = '#8bd889';
    bar.connect('repaint', area => {
        const cr = area.get_context();
        const width = area.get_width();
        const barHeight = area.get_height();
        if (width > 0 && barHeight > 0) {
            const radius = barHeight / 2;
            const pill = (w, alpha, [r, g, b]) => {
                cr.newSubPath();
                cr.arc(radius, radius, radius, Math.PI / 2, Math.PI * 1.5);
                cr.arc(w - radius, radius, radius, -Math.PI / 2, Math.PI / 2);
                cr.closePath();
                cr.setSourceRGBA(r, g, b, alpha);
                cr.fill();
            };
            pill(width, 0.28, [0.5, 0.5, 0.5]);
            const fillWidth = Math.max(barHeight, width * Math.max(0, Math.min(100, bar._value)) / 100);
            if (bar._value > 0) {
                const [r, g, b] = rgbaFromHex(bar._color);
                pill(fillWidth, 1, [r, g, b]);
            }
        }
        cr.$dispose();
    });
    return bar;
}

// A small line graph of recent values. Percentages use a fixed 0-100 scale;
// network speeds scale to the largest recent value.
function makePanelGraph(fixedScale) {
    const canvas = new St.DrawingArea({y_align: Clutter.ActorAlign.CENTER});
    canvas._history = [];
    canvas._color = '#8bd889';
    canvas._fixedScale = fixedScale;
    canvas.connect('repaint', area => {
        const cr = area.get_context();
        const width = area.get_width();
        const height = area.get_height();
        const history = canvas._history;
        if (width > 0 && height > 0) {
            const [r, g, b] = rgbaFromHex(canvas._color);
            cr.setSourceRGBA(0.5, 0.5, 0.5, 0.28);
            cr.rectangle(0, height - 1, width, 1);
            cr.fill();
            if (history.length > 1) {
                const max = canvas._fixedScale ? 100 : Math.max(...history, 1);
                const step = width / (PANEL_GRAPH_POINTS - 1);
                const xAt = i => width - (history.length - 1 - i) * step;
                const yAt = i => 1 + (height - 3) * (1 - Math.min(history[i], max) / max);
                cr.moveTo(xAt(0), height - 1);
                for (let i = 0; i < history.length; i++)
                    cr.lineTo(xAt(i), yAt(i));
                cr.lineTo(width, height - 1);
                cr.closePath();
                cr.setSourceRGBA(r, g, b, 0.25);
                cr.fill();
                cr.moveTo(xAt(0), yAt(0));
                for (let i = 1; i < history.length; i++)
                    cr.lineTo(xAt(i), yAt(i));
                cr.setSourceRGBA(r, g, b, 1);
                cr.setLineWidth(1.5);
                cr.stroke();
            }
        }
        cr.$dispose();
    });
    return canvas;
}

function makeWaveChart(color, height = 36) {
    const canvas = new St.DrawingArea({height, x_expand: true});
    canvas._history = [];
    canvas._color = color;
    canvas._chartHeight = height;
    canvas._maxPoints = CHART_POINTS;
    canvas.connect('repaint', area => {
        const cr = area.get_context();
        const history = canvas._history;
        const width = area.get_width() || 148;
        const chartHeight = canvas._chartHeight;
        if (history.length < 2) {
            cr.$dispose();
            return;
        }

        const max = Math.max(...history, 1);
        const step = width / Math.max(1, history.length);
        const [r, g, b] = rgbaFromHex(canvas._color);

        const barWidth = Math.max(2, step * 0.6);
        cr.setSourceRGBA(r, g, b, 0.8);
        for (let i = 0; i < history.length; i++) {
            const barHeight = Math.max(2, history[i] / max * (chartHeight - 4));
            cr.rectangle(i * step, chartHeight - barHeight, barWidth, barHeight);
        }
        cr.fill();
        cr.$dispose();
    });
    return canvas;
}

function makeCpuTimeline(color, height = 70) {
    const canvas = new St.DrawingArea({height, x_expand: true});
    canvas._history = [];
    canvas._color = color;
    canvas._chartHeight = height;
    canvas._maxPoints = 3600;
    canvas._rangeSeconds = 60;
    canvas.connect('repaint', area => {
        const cr = area.get_context();
        const width = area.get_width();
        const chartHeight = canvas._chartHeight;
        const left = 4;
        const right = 4;
        const top = 4;
        const bottom = 4;
        const plotWidth = width - left - right;
        const plotHeight = chartHeight - top - bottom;

        cr.setLineWidth(1);
        for (const fraction of [0, 0.5, 1]) {
            const y = top + plotHeight * fraction;
            cr.setSourceRGBA(0.5, 0.5, 0.5, 0.3);
            cr.moveTo(left, y);
            cr.lineTo(width - right, y);
            cr.stroke();
        }

        const sampleInterval = Math.max(1, canvas._sampleInterval ?? 1);
        const history = canvas._history.slice(-Math.ceil(canvas._rangeSeconds / sampleInterval));
        if (history.length > 1 && plotWidth > 0 && plotHeight > 0) {
            const step = plotWidth / (history.length - 1);
            const [r, g, b] = rgbaFromHex(canvas._color);
            const xAt = index => left + index * step;
            const yAt = index => top + plotHeight * (1 - history[index] / 100);

            cr.moveTo(xAt(0), chartHeight - bottom);
            cr.lineTo(xAt(0), yAt(0));
            for (let i = 1; i < history.length; i++)
                cr.lineTo(xAt(i), yAt(i));
            cr.lineTo(xAt(history.length - 1), chartHeight - bottom);
            cr.closePath();
            cr.setSourceRGBA(r, g, b, 0.2);
            cr.fill();

            cr.moveTo(xAt(0), yAt(0));
            for (let i = 1; i < history.length; i++)
                cr.lineTo(xAt(i), yAt(i));
            cr.setSourceRGBA(r, g, b, 1);
            cr.setLineWidth(2);
            cr.stroke();
        }
        cr.$dispose();
    });
    return canvas;
}

// ── Indicator ──────────────────────────────────────────────────────────────

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.0, _('System Monitor'));
        this._ext = ext;
        this._settings = ext.getSettings();
        this._lastData = null;

        this.add_style_class_name('sysmon-panel-indicator');
        this.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === 3 &&
                this._settings.get_boolean('open-preferences-on-right-click')) {
                this._ext.openPreferences();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._buildPanel();
        this._buildPopup();
        this._settingsChangedIds = INDICATOR_SETTINGS.map(key =>
            this._settings.connect(`changed::${key}`, () => {
                // Readings from the previous sensor do not belong on the graph.
                if (key === 'temp-sensor')
                    this._groups.temp.graph._history = [];
                this._syncVisibility();
                if (this._lastData)
                    this.update(this._lastData);
            }));
        this._syncVisibility();
    }

    // ── Panel ──────────────────────────────────────────────────────────────

    _buildPanel() {
        this._panelBox = new St.BoxLayout({
            style_class: 'sysmon-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._panelBox);

        this._groups = {};
        for (const key of PANEL_ORDER) {
            this._groups[key] = this._makePanelMetric(key);
            this._panelBox.add_child(this._groups[key].item);
        }
    }

    _makePanelMetric(key) {
        const def = PANEL_ITEMS[key];
        const item = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER});
        const divider = new St.Widget({
            style_class: 'sysmon-panel-divider',
            y_align: Clutter.ActorAlign.CENTER,
        });
        item.add_child(divider);

        const box = new St.BoxLayout({
            ...boxLayoutDirection(true),
            style_class: 'sysmon-panel-metric',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const row = new St.BoxLayout({
            style_class: 'sysmon-panel-row',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const icon = makeIcon(this._ext, def.icon, 'sysmon-panel-icon');
        const label = noEllipsis(new St.Label({
            text: getPanelLabel(key),
            style_class: 'sysmon-panel-label',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const value = noEllipsis(new St.Label({
            text: '0%',
            style_class: `sysmon-panel-value${def.setting === 'network' ? ' sysmon-panel-net-value' : ''}`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const inlineBar = def.bar ? makeUsageBar(4, true) : null;
        const graph = makePanelGraph(def.bar || def.fixedScale);
        row.add_child(icon);
        row.add_child(label);
        row.add_child(value);
        if (inlineBar)
            row.add_child(inlineBar);
        row.add_child(graph);
        box.add_child(row);

        // A bar under the row, as wide as the row. Items without a usage bar
        // get an invisible one, so every item's text sits at the same height.
        const underBar = makeUsageBar(3);
        if (!def.bar)
            underBar.opacity = 0;
        box.add_child(underBar);
        item.add_child(box);

        const group = {key, def, item, divider, row, icon, label, value, inlineBar, underBar, graph, color: null};
        icon.connect('notify::icon-size', () => this._fitBar(group));

        for (const text of [label, value]) {
            // Measure after the new style has been applied to the label; during
            // 'style-changed' the label can still report its previous font.
            let pendingSource = 0;
            text.connect('style-changed', () => {
                if (pendingSource)
                    return;
                pendingSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    pendingSource = 0;
                    this._sizePanelWidgets(group, text);
                    return GLib.SOURCE_REMOVE;
                });
            });
            text.connect('destroy', () => {
                if (pendingSource)
                    GLib.source_remove(pendingSource);
                pendingSource = 0;
            });
        }

        return group;
    }

    // Size the icon, inline bar and graph from the label's line height.
    _sizePanelWidgets(group, text) {
        const [, lineHeight] = text.get_preferred_height(-1);
        if (!(lineHeight > 0))
            return;
        const iconSize = Math.round(lineHeight * PANEL_ICON_TO_LINE_RATIO);
        if (iconSize !== group.icon._panelIconSize) {
            group.icon._panelIconSize = iconSize;
            group.icon.set_icon_size(iconSize);
        }
        if (group.inlineBar) {
            group.inlineBar.set_width(Math.round(lineHeight * 3));
            group.inlineBar.set_height(Math.max(3, Math.round(lineHeight * 0.3)));
        }
        group.graph.set_width(Math.round(lineHeight * 3.5));
        group.graph.set_height(Math.round(lineHeight));
    }

    // The bar is as wide as the icon, label and value above it.
    _fitBar(group) {
        if (!group.underBar)
            return;
        const [, natural] = group.row.get_preferred_width(-1);
        const width = Math.round(natural);
        if (width !== group.underBar.width)
            group.underBar.set_width(width);
    }

    _itemColor(key) {
        return this._settings.get_string(`${key}-color`);
    }

    // The colour of one part of a panel item, or null for the panel's text colour.
    _partColor(key, part, pct) {
        if (this._settings.get_boolean('monochrome-mode'))
            return null;
        const mode = this._settings.get_string(`panel-${key}-${part}-color`);
        if (mode === 'text')
            return null;
        if (mode === 'gyr' && pct !== null)
            return getThresholdColor(pct) ?? this._itemColor(key);
        return this._itemColor(key);
    }

    _applyPanelColor(group, pct) {
        const style = color => color ? `color: ${color};` : null;
        const icon = style(this._partColor(group.key, 'icon', pct));
        const value = style(this._partColor(group.key, 'value', pct));
        // A text label stands in for the icon, so it follows the icon's colour.
        for (const [actor, css] of [[group.icon, icon], [group.label, icon], [group.value, value]]) {
            if (actor.get_style() !== css)
                actor.set_style(css);
        }
        const barPart = group.def.bar ? 'bar' : 'graph';
        const barColor = this._partColor(group.key, barPart, pct) ?? getMonochromeColor();
        for (const bar of [group.inlineBar, group.underBar]) {
            if (bar) {
                bar._color = barColor;
                bar._value = pct ?? 0;
                bar.queue_repaint();
            }
        }
        group.graph._color = barColor;
        group.graph.queue_repaint();
    }

    _pushGraph(group, value) {
        if (value === null || value === undefined)
            return;
        group.graph._history.push(Math.max(0, value));
        while (group.graph._history.length > PANEL_GRAPH_POINTS)
            group.graph._history.shift();
        group.graph.queue_repaint();
    }

    // ── Popup (stock GNOME menu items) ─────────────────────────────────────

    _addPopupItem(content) {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        // Non-interactive rows are styled as disabled (greyed text); these are just informational.
        item.remove_style_pseudo_class('insensitive');
        item.add_child(content);
        this.menu.addMenuItem(item);
        return item;
    }

    _makeColumn() {
        return new St.BoxLayout({
            ...boxLayoutDirection(true),
            x_expand: true,
            style_class: 'sysmon-column',
        });
    }

    _makeDim(label) {
        label.opacity = 255;
        return label;
    }

    _buildPopup() {
        this.menu.box.add_style_class_name('sysmon-popup');

        const title = new St.BoxLayout({x_expand: true});
        title.add_child(new St.Label({
            text: _('System Monitor'),
            style_class: 'sysmon-popup-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const settingsButton = new St.Button({
            style_class: 'icon-button',
            can_focus: true,
            accessible_name: _('Open Settings'),
            child: new St.Icon({icon_name: 'preferences-system-symbolic', icon_size: 16}),
        });
        settingsButton.connect('clicked', () => {
            this.menu.close();
            this._ext.openPreferences();
        });
        title.add_child(settingsButton);
        this._addPopupItem(title);

        this._metrics = {};
        this._metrics.cpu = this._makePopupMetric('cpu', _('CPU'));
        this._buildCpuHistory();
        this._metrics.gpu = this._makePopupMetric('gpu', _('GPU'));
        this._metrics.ram = this._makePopupMetric('ram', _('RAM'));
        this._metrics.swap = this._makePopupMetric('swap', _('Swap'));
        this._metrics.disk = this._makePopupMetric('disk', _('Disk'), true);
        this._buildNetwork();

        this._systemSeparator = new PopupMenu.PopupSeparatorMenuItem(_('System'));
        this.menu.addMenuItem(this._systemSeparator);
        this._systemRows = {};
        this._systemItems = [];
        for (const [key, title_] of [
            ['os', _('OS')], ['kernel', _('Kernel')],
            ['uptime', _('Uptime')], ['hostname', _('Hostname')],
        ]) {
            const row = new St.BoxLayout({x_expand: true});
            row.add_child(this._makeDim(new St.Label({text: title_, x_expand: true})));
            const value = new St.Label({text: '—', x_align: Clutter.ActorAlign.END});
            value.clutter_text.set_ellipsize(Pango.EllipsizeMode.MIDDLE);
            row.add_child(value);
            this._systemRows[key] = value;
            this._systemItems.push(this._addPopupItem(row));
        }
    }

    _makePopupMetric(key, title, withIo = false) {
        const column = this._makeColumn();
        const top = new St.BoxLayout({x_expand: true, style_class: 'sysmon-metric-row'});
        const icon = makeIcon(this._ext, PANEL_ITEMS[key].icon, 'sysmon-metric-icon', 16);
        top.add_child(icon);
        const name = new St.Label({
            text: title,
            style_class: 'sysmon-metric-name',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        top.add_child(name);
        const detail = this._makeDim(new St.Label({
            style_class: 'sysmon-metric-detail',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const value = new St.Label({
            text: '0%',
            style_class: 'sysmon-metric-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        top.add_child(detail);
        top.add_child(value);
        column.add_child(top);

        const bar = makeUsageBar(6);
        column.add_child(bar);

        let io = null;
        if (withIo) {
            io = this._makeDim(new St.Label({style_class: 'sysmon-metric-detail'}));
            column.add_child(io);
        }
        return {item: this._addPopupItem(column), icon, name, detail, value, bar, io};
    }

    _buildCpuHistory() {
        const column = this._makeColumn();
        const header = new St.BoxLayout({x_expand: true, style_class: 'sysmon-metric-row'});
        this._cpuHistoryTitle = new St.Label({
            text: _('CPU Usage'),
            style_class: 'sysmon-metric-name',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._cpuHistoryTitle);

        this._cpuChart = makeCpuTimeline(this._itemColor('cpu'));
        this._rangeButtons = [];
        for (const [label, seconds] of [['1m', 60], ['5m', 300], ['15m', 900], ['1h', 3600]]) {
            const button = new St.Button({
                label,
                style_class: 'button sysmon-range',
                can_focus: true,
                toggle_mode: true,
                checked: seconds === 60,
            });
            button.connect('clicked', () => {
                this._cpuChart._rangeSeconds = seconds;
                for (const other of this._rangeButtons)
                    other.checked = other === button;
                this._cpuChart.queue_repaint();
            });
            this._rangeButtons.push(button);
            header.add_child(button);
        }
        column.add_child(header);
        column.add_child(this._cpuChart);
        this._cpuHistoryItem = this._addPopupItem(column);
    }

    _buildNetwork() {
        const column = this._makeColumn();
        this._netRows = {};
        const makeRow = (key, title) => {
            const row = new St.BoxLayout({x_expand: true, style_class: 'sysmon-metric-row'});
            const icon = makeIcon(this._ext, key, 'sysmon-metric-icon', 16);
            const name = new St.Label({
                text: title,
                style_class: 'sysmon-metric-name',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.add_child(icon);
            row.add_child(name);
            this._netRows[key] = {icon, name};
            const value = new St.Label({
                text: '0',
                style_class: 'sysmon-metric-value',
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.add_child(value);
            column.add_child(row);
            return value;
        };
        this._upValue = makeRow('upload', _('Upload'));
        this._downValue = makeRow('download', _('Download'));
        this._netChart = makeWaveChart(this._itemColor('download'));
        column.add_child(this._netChart);
        this._netItem = this._addPopupItem(column);
    }

    // ── Updates ────────────────────────────────────────────────────────────

    update(data) {
        this._lastData = data;
        const {cpu, cpuTemp, gpu, mem, net, disk, system} = data;
        const mono = this._settings.get_boolean('monochrome-mode');

        // Panel
        this._groups.cpu.value.set_text(`${cpu}%`);
        this._groups.gpu.value.set_text(gpu === null ? '—' : `${gpu}%`);
        this._groups.ram.value.set_text(`${mem.ramPct}%`);
        this._groups.swap.value.set_text(`${mem.swapPct}%`);
        this._groups.disk.value.set_text(disk ? `${disk.diskPct}%` : '—');
        this._applyPanelColor(this._groups.cpu, cpu);
        this._applyPanelColor(this._groups.gpu, gpu);
        this._applyPanelColor(this._groups.ram, mem.ramPct);
        this._applyPanelColor(this._groups.swap, mem.swapPct);
        this._applyPanelColor(this._groups.disk, disk ? disk.diskPct : null);
        this._applyPanelColor(this._groups.upload, 0);
        this._applyPanelColor(this._groups.download, 0);
        const temp = data.sensorTemp;
        this._groups.temp.value.set_text(this._formatTemp(temp));
        // Temperatures have their own yellow and red points; map them onto
        // the usage thresholds.
        let level = null;
        if (temp !== null)
            level = temp >= TEMP_CRITICAL_C ? 90 : temp >= TEMP_WARNING_C ? 65 : 0;
        this._applyPanelColor(this._groups.temp, level);
        this._pushGraph(this._groups.temp, temp);
        if (net) {
            this._groups.upload.value.set_text(_formatSpeed(net.upKB, this._settings));
            this._groups.download.value.set_text(_formatSpeed(net.downKB, this._settings));
        }
        this._pushGraph(this._groups.cpu, cpu);
        this._pushGraph(this._groups.gpu, gpu);
        this._pushGraph(this._groups.ram, mem.ramPct);
        this._pushGraph(this._groups.swap, mem.swapPct);
        this._pushGraph(this._groups.disk, disk ? disk.diskPct : null);
        this._pushGraph(this._groups.upload, net?.upKB);
        this._pushGraph(this._groups.download, net?.downKB);
        for (const group of Object.values(this._groups))
            this._fitBar(group);

        // Popup
        // Each section keeps its own colour so it is easy to tell apart.
        const popupColor = key => mono ? getMonochromeColor() : this._itemColor(key);
        const tint = (actor, key) => actor.set_style(mono ? null : `color: ${this._itemColor(key)};`);
        for (const key of Object.keys(this._metrics)) {
            tint(this._metrics[key].icon, key);
            tint(this._metrics[key].name, key);
        }
        tint(this._cpuHistoryTitle, 'cpu');
        for (const key of ['upload', 'download']) {
            tint(this._netRows[key].icon, key);
            tint(this._netRows[key].name, key);
        }
        const setMetric = (key, pct, detail) => {
            const metric = this._metrics[key];
            metric.value.set_text(pct === null ? '—' : `${pct}%`);
            metric.detail.set_text(detail ?? '');
            metric.bar._value = pct ?? 0;
            metric.bar._color = popupColor(key);
            metric.bar.queue_repaint();
        };
        setMetric('cpu', cpu, this._formatCpuTemp(cpuTemp));
        setMetric('gpu', gpu, _formatGpuType());
        setMetric('ram', mem.ramPct, `${_formatMemory(mem.ramUsedMB)} / ${_formatMemory(mem.ramTotalMB)}`);
        setMetric('swap', mem.swapPct, mem.swapTotalMB
            ? `${_formatMemory(mem.swapUsedMB)} / ${_formatMemory(mem.swapTotalMB)}`
            : _('Not available'));
        if (disk) {
            setMetric('disk', disk.diskPct,
                `${_formatDiskSpace(disk.diskUsedGiB)} / ${_formatDiskSpace(disk.diskTotalGiB)}`);
            this._metrics.disk.io.set_text(
                `${_('Read')} ${_formatSpeed(disk.readKBs, this._settings)} · ` +
                `${_('Write')} ${_formatSpeed(disk.writeKBs, this._settings)}`);
        } else {
            setMetric('disk', null, _('Not available'));
            this._metrics.disk.io.set_text('');
        }

        pushChartHistory(this._cpuChart, cpu);
        this._cpuChart._sampleInterval = this._settings.get_int('refresh-interval');
        this._cpuChart._color = mono ? getMonochromeColor() : this._itemColor('cpu');

        if (net) {
            const up = _splitSpeed(net.upKB, this._settings);
            const down = _splitSpeed(net.downKB, this._settings);
            this._upValue.set_text(`${up.val} ${up.unit}`);
            this._downValue.set_text(`${down.val} ${down.unit}`);
            this._netChart._color = mono ? getMonochromeColor() : this._itemColor('download');
            pushChartHistory(this._netChart, net.upKB + net.downKB);
        }

        if (system) {
            this._systemRows.os.set_text(system.osName);
            this._systemRows.kernel.set_text(system.kernel);
            this._systemRows.uptime.set_text(system.uptime);
            this._systemRows.hostname.set_text(system.hostname);
        }
        this._syncVisibility();
    }

    _formatTemp(celsius) {
        if (celsius === null || celsius === undefined)
            return '—';
        return this._settings.get_string('temperature-unit') === 'fahrenheit'
            ? `${Math.round(celsius * 9 / 5 + 32)}°F`
            : `${celsius}°C`;
    }

    _formatCpuTemp(cpuTemp) {
        if (!this._settings.get_boolean('popup-show-thermal') ||
            cpuTemp === null || cpuTemp === undefined)
            return '';
        if (this._settings.get_string('temperature-unit') === 'fahrenheit')
            return `${Math.round(cpuTemp * 9 / 5 + 32)}°F`;
        return `${cpuTemp}°C`;
    }

    _syncVisibility() {
        const readout = this._settings.get_string('panel-readout');
        const showDividers = this._settings.get_boolean('panel-show-dividers');
        let anyBefore = false;
        for (const key of PANEL_ORDER) {
            const group = this._groups[key];
            const setting = group.def.setting;
            const visible = this._settings.get_boolean(`show-${setting}`);
            const mode = this._settings.get_string(`panel-${setting}-display`);
            group.item.visible = visible;
            group.icon.visible = mode !== 'text';
            group.label.visible = mode !== 'icon';
            // Network speeds have no usage bar, so they fall back to their value.
            let showValue = true;
            let inlineBar = false;
            let underBar = false;
            let graph = false;
            switch (readout) {
            case 'bar':
                if (group.def.bar) {
                    showValue = false;
                    inlineBar = true;
                }
                break;
            case 'value-bar':
                underBar = true;
                break;
            case 'graph':
                showValue = false;
                graph = true;
                break;
            case 'value-graph':
                graph = true;
                break;
            }
            group.value.visible = showValue;
            if (group.inlineBar)
                group.inlineBar.visible = inlineBar;
            group.underBar.visible = underBar;
            group.graph.visible = graph;
            group.divider.visible = showDividers && anyBefore;
            anyBefore = anyBefore || visible;
        }

        const hasGpu = _gpuType !== 'none';
        const popup = key => this._settings.get_boolean(`popup-show-${key}`);
        this._metrics.cpu.item.visible = popup('cpu');
        this._cpuHistoryItem.visible = popup('cpu');
        this._metrics.gpu.item.visible = popup('gpu') && hasGpu;
        this._metrics.ram.item.visible = popup('ram');
        this._metrics.swap.item.visible = popup('swap');
        this._metrics.disk.item.visible = popup('disk');
        this._netItem.visible = popup('network');
    }

    destroy() {
        for (const id of this._settingsChangedIds)
            this._settings.disconnect(id);
        this._settingsChangedIds = [];
        super.destroy();
    }
});

function _formatSpeed(kb, settings) {
    const units = settings?.get_string('network-units') ?? 'auto';
    if (units === 'mbps' || (units === 'auto' && kb >= 1024))
        return `${(kb / 1024).toFixed(1)}${_('MB/s')}`;
    return `${kb}${_('KB/s')}`;
}

function _splitSpeed(kb, settings) {
    const units = settings?.get_string('network-units') ?? 'auto';
    if (units === 'mbps' || (units === 'auto' && kb >= 1024))
        return {val: (kb / 1024).toFixed(1), unit: _('MB/s')};
    return {val: kb.toString(), unit: _('KB/s')};
}

function _formatMemory(mb) {
    if (mb >= 1024)
        return `${(mb / 1024).toFixed(1)} ${_('GiB')}`;
    return `${mb} ${_('MiB')}`;
}

function _formatDiskSpace(gib) {
    return `${gib.toFixed(1)} ${_('GiB')}`;
}

function _formatGpuType() {
    if (_gpuType === 'nvidia')
        return 'NVIDIA';
    if (_gpuType === 'amd')
        return 'AMD';
    if (_gpuType === 'intel')
        return 'Intel';
    return _('GPU');
}

// ── Main Extension ─────────────────────────────────────────────────────────

export default class SysMonExtension extends Extension {
    constructor(metadata) {
        super(metadata);
        this._indicator = null;
        this._timerId = null;
        this._gpuPct = 0;
        this._settings = null;
        this._tickInProgress = false;
        this._refreshChangedId = 0;
        this._placementChangedIds = [];
        this._indicators = [];
        this._active = false;
    }

    async enable() {
        this._active = true;
        this._settings = this.getSettings();
        this._refreshChangedId = this._settings.connect('changed::refresh-interval', () => {
            this._restartTimer();
            this._tick();
        });
        this._placementChangedIds = ['panel-position', 'display-mode'].map(key =>
            this._settings.connect(`changed::${key}`, () => this._rebuildIndicators()));
        this._rebuildIndicators();

        await Promise.all([detectGpu(), discoverCpuTempSensor(), discoverSensors()]);
        if (!this._active)
            return;
        this._gpuPct = 0;
        this._startTimer();
        this._tick();
    }

    _getTargetPanels() {
        const panels = [Main.panel];
        if (this._settings.get_string('display-mode') !== 'all')
            return panels;

        const candidates = global.dashToPanel?.panels ?? [];
        for (const candidate of candidates) {
            const panel = candidate?.panel ?? candidate;
            if (panel?.addToStatusArea && !panels.includes(panel))
                panels.push(panel);
        }
        return panels;
    }

    _rebuildIndicators() {
        for (const indicator of this._indicators)
            indicator.destroy();
        this._indicators = [];

        const position = this._settings.get_string('panel-position');
        const box = ['left', 'center', 'right'].includes(position) ? position : 'right';
        const panels = this._getTargetPanels();
        panels.forEach((panel, index) => {
            const indicator = new Indicator(this);
            panel.addToStatusArea(`${this.uuid}-${index}`, indicator, 0, box);
            this._indicators.push(indicator);
        });
        this._indicator = this._indicators[0] ?? null;
    }

    _startTimer() {
        const interval = this._settings.get_int('refresh-interval');
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _restartTimer() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = null;
        }

        this._startTimer();
    }

    _getSensorTemperature() {
        const id = this._settings.get_string('temp-sensor');
        // An unknown id (removed hardware) falls back to the CPU sensor.
        return readTemperature(_sensorPaths.get(id) ?? _cpuTempPath);
    }

    _tick() {
        if (!this._active || this._tickInProgress)
            return;

        this._tickInProgress = true;
        Promise.all([
            getCpuPercent(),
            getCpuTemperature(),
            getMemInfo(),
            getNetSpeed(),
            getDiskInfo(),
            getSystemInfo(),
            this._getSensorTemperature(),
        ]).then(([cpu, cpuTemp, mem, net, disk, system, sensorTemp]) => {
            const payload = {cpu, cpuTemp, mem, net, disk, system, sensorTemp};

            if (_gpuType !== 'none') {
                return getGpuPercent().then(gpu => {
                    this._gpuPct = gpu;
                    this._updateIndicators({
                        ...payload,
                        gpu: _gpuType !== 'none' ? this._gpuPct : null,
                    });
                });
            }

            this._updateIndicators({
                ...payload,
                gpu: _gpuType !== 'none' ? this._gpuPct : null,
            });
        }).catch(error => console.debug(`SysMon update failed: ${error}`))
            .finally(() => this._tickInProgress = false);
    }

    _updateIndicators(data) {
        if (!this._active)
            return;
        for (const indicator of this._indicators)
            indicator.update(data);
    }

    disable() {
        this._active = false;
        stopIntelGpuSampling();
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = null;
        }
        if (this._settings && this._refreshChangedId) {
            this._settings.disconnect(this._refreshChangedId);
            this._refreshChangedId = 0;
        }
        if (this._settings) {
            for (const id of this._placementChangedIds)
                this._settings.disconnect(id);
        }
        this._placementChangedIds = [];

        for (const indicator of this._indicators)
            indicator.destroy();
        this._indicators = [];
        this._indicator = null;
        this._settings = null;
        _prevCpu = null;
        _prevNet = null;
        _prevDiskIo = null;
        _diskError = null;
        _cpuTempPath = null;
        _sensorPaths = new Map();
        _gpuType = null;
        _gpuPath = null;
        _gpuError = null;
        this._gpuPct = 0;
        this._tickInProgress = false;
    }
}
