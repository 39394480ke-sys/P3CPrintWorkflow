import hashlib
import json
import math
import sys
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile

job = Path(sys.argv[sys.argv.index("--")+1])
request = json.loads((job / "settings.json").read_text(encoding="utf-8"))
model = json.loads((job / "model.json").read_text(encoding="utf-8"))
with ZipFile(job / "print.gcode.3mf") as z:
    plate = ET.fromstring(z.read("Metadata/slice_info.config")).find("plate")
    meta = {e.get("key"):e.get("value") for e in plate.findall("metadata")}
    cfg = json.loads(z.read("Metadata/project_settings.config"))
    used = [f.attrib for f in plate.findall("filament") if f.get("used_for_object") == "true" and float(f.get("used_g","0")) > 0]
    objects = [x for x in plate.findall("object") if x.get("skipped") == "false"]
    if meta.get("printer_model_id") != "N11" or cfg.get("printer_settings_id") != "Bambu Lab P3C 0.4 nozzle":
        raise ValueError("P3C machine ID is missing or incorrect; slice package blocked")
    if cfg.get("print_settings_id") != "0.20mm Standard @BBL P3C" or float(cfg.get("layer_height",0)) != .2:
        raise ValueError("Wrong process preset or layer height")
    if cfg.get("enable_support") != "1" or cfg.get("support_type") != "tree(auto)" or int(cfg.get("support_threshold_angle",0)) != 25:
        raise ValueError("Tree support settings did not survive slicing")
    expected = {str(c["slot"]):c["hex"].upper() for c in model["colors"]}
    if len(objects) != 1 or {f["id"]:f["color"][:7].upper() for f in used} != expected:
        raise ValueError("Sliced object or filament channels do not match the approved model")
    if cfg.get("filament_settings_id") != ["Bambu PLA Basic @BBL P3C"] * len(used):
        raise ValueError("At least one filament preset is not Bambu PLA Basic")
    if len(used) > request["max_colors"] or any(f.get("type") != "PLA" for f in used):
        raise ValueError("Sliced filament constraints are invalid")
    md5 = hashlib.md5()
    with z.open("Metadata/plate_1.gcode") as f:
        while chunk := f.read(1024 * 1024):
            md5.update(chunk)
    if md5.hexdigest().lower() != z.read("Metadata/plate_1.gcode.md5").decode().strip().lower():
        raise ValueError("Embedded G-code checksum mismatch")
    thumb = z.read("Metadata/plate_1.png")
    if not thumb.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Missing slice thumbnail")
    (job/"slice.png").write_bytes(thumb)
    report = json.loads((job/"result.json").read_text(encoding="utf-8"))
    if report["return_code"] != 0:
        raise ValueError(report.get("error_string", "Slicing failed"))
    plate_report = report["sliced_plates"][0]
    if len(plate_report["objects"]) != 1 or abs(plate_report["objects"][0]["bbox"]["height"]-request["height_mm"]) > .05:
        raise ValueError("Sliced object height does not match request")
    if plate_report.get("warning_message"):
        raise ValueError(plate_report["warning_message"])
    summary = {
        "printer":"P3C","printer_id":"N11","layer_mm":.2,"threshold_deg":25,
        "objects":len(objects),"seconds":int(meta["prediction"]),"grams":float(meta["weight"]),
        "filaments":[{"slot":int(f["id"]),"hex":f["color"],"grams":float(f["used_g"])} for f in used],
        "checksum":md5.hexdigest()
    }
    if not math.isfinite(summary["grams"]) or summary["grams"] <= 0:
        raise ValueError("Slicer did not report material consumption")
    (job/"slice.json").write_text(json.dumps(summary,ensure_ascii=False),encoding="utf-8")
