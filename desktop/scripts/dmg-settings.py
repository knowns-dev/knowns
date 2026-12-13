# dmgbuild configuration for Knowns.dmg (headless CI + local macOS compatible — writes .DS_Store directly).
import os

d = defines  # noqa: F821 (injected by dmgbuild)
app = d["app"]

files = [app]
symlinks = {"Applications": "/Applications"}
if d.get("volicon"):
    icon = d["volicon"]
if d.get("size"):
    size = d["size"]

format = "UDZO"
filesystem = "HFS+"

show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
default_view = "icon-view"
arrange_by = None
icon_size = int(d.get("icon_size", 120))
text_size = 13

w = int(d.get("width", 660))
h = int(d.get("height", 400))
# Finder window height includes the 28pt macOS titlebar; content area matches background w x h.
window_rect = ((220, 140), (w, h + 28))

icon_locations = {
    os.path.basename(app): (int(d.get("app_x", 175)), int(d.get("app_y", 203))),
    "Applications": (int(d.get("apps_x", 485)), int(d.get("apps_y", 203))),
}

if d.get("background"):
    # dmgbuild automatically picks up sibling background@2x.png for Retina displays.
    background = d["background"]
