# System Monitor

A GNOME Shell extension that shows CPU, GPU, RAM, swap, disk, network and temperature
readings in the top panel, with a popup for details and history.

This is a fork of [talhasiddique7/sys-monitor](https://github.com/talhasiddique7/sys-monitor)
with its own panel, popup and settings. It supports GNOME Shell 45-51 and installs as
`sysmonitor@wtbenica`, apart from the version on extensions.gnome.org.

## Following the original

The two codebases are no longer merged. Individual fixes are copied over by hand:

```bash
git fetch upstream
git log --oneline HEAD..upstream/main
```

After reviewing the new commits and copying anything useful, mark them as reviewed so
the list starts empty next time. This changes no files:

```bash
git merge -s ours upstream/main -m "Mark upstream as reviewed"
```

## Install

Requires `jq`, `gettext` and the `gnome-extensions` tool.

```bash
make pack
```

Then log out and back in (on X11, restarting GNOME Shell is enough).

## Configuration

Open **Extensions → System Monitor → Settings** to customize:

| Setting | Description | Default |
|---------|-------------|---------|
| Refresh interval | Update frequency (1-10 seconds) | 2s |
| Panel position | Place the indicator on the left, center, or right panel box | Right |
| Display mode | Show on the primary panel or all Dash to Panel panels (falls back to primary if unavailable) | Primary display |
| Open preferences on right-click | Open the settings window from the panel indicator | Enabled |
| Monochrome mode | Use one neutral color and ignore the color settings | Disabled |
| Temperature item | Show a chosen hardware temperature sensor in the panel (yellow at 70 °C and red at 85 °C when selected) | Disabled |
| Color (per item) | Colour of each measurement, plus upload and download; used in the popup and panel | One per item |
| Icon, value, bar/graph colouring (per item) | The item's colour, the item's colour turning yellow then red by usage (not for network), or the panel text colour | Item colour |
| Readout | What the panel shows for each measurement: value, usage bar, value and bar, graph over time, or value and graph | Value |
| Show dividers | Draw a thin line between panel items | Enabled |
| Panel display (per item) | Show each item as an icon, text, or both | Icon |
| Panel: CPU | Display CPU usage in the panel | Enabled |
| Panel: GPU | Display GPU usage in the panel when supported | Disabled |
| Panel: RAM | Display RAM usage in the panel | Enabled |
| Panel: Swap | Display swap usage in the panel | Enabled |
| Panel: Disk | Display root filesystem usage in the panel | Disabled |
| Panel: Network | Display upload and download speeds in the panel | Enabled |
| Popup: CPU graph | Display the CPU graph and temperature in the popup | Enabled |
| Popup: Thermal | Display CPU temperature separately when a sensor is available | Enabled |
| Popup: RAM graph | Display the RAM graph in the popup | Enabled |
| Popup: GPU graph | Display GPU load in the popup | Enabled |
| Popup: Swap graph | Display the swap graph in the popup | Enabled |
| Popup: Disk | Display root filesystem capacity and usage in the popup | Enabled |
| Popup: Network graphs | Display upload and download graphs in the popup | Enabled |

Preferences are organized into Global, CPU, GPU, RAM, Swap, Disk, Temperature, Network
and About pages. The About page shows the extension's metadata version and supported
GNOME Shell releases, plus links to this repository and the original project.

## Translations

UI strings use gettext and live in `po/`. Spanish is included. `make check` fails when a
string is missing a translation.

## Checks

```bash
make check
```

## GPU support

- NVIDIA: `nvidia-smi` in PATH
- AMD: `gpu_busy_percent` on a DRM card
- Intel: `intel_gpu_top` (from `intel-gpu-tools`), which needs `CAP_PERFMON`

## License

MIT, see `LICENSE`. Original work by [@talhasiddique7](https://github.com/talhasiddique7).
The dropdown icon is from [Lucide](https://lucide.dev) (ISC); see `icons/LICENSE-lucide.txt`.
