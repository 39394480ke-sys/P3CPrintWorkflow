from math import cos, hypot, radians, sin

import numpy as np


def rotation_for(pitch_deg, roll_deg):
    pitch, roll = radians(pitch_deg), radians(roll_deg)
    cp, sp, cr, sr = cos(pitch), sin(pitch), cos(roll), sin(roll)
    # Rotate about X, then Y, keeping the model's original heading.
    return np.array(((cr, sr * sp, sr * cp), (0, cp, -sp), (-sr, cr * sp, cr * cp)))


def auto_tilt(points, height_mm, cut_mm):
    if cut_mm == 0:
        return 0, 0

    lower, upper = points.min(axis=0), points.max(axis=0)
    points = (points - (lower + upper) / 2) * ((height_mm + cut_mm) / (upper[2] - lower[2]))
    # Give each occupied XY cell one vote so densely tessellated details do not
    # dominate the lower surface estimate.
    step = max(0.65, max(np.ptp(points[:, :2], axis=0)) / 160)
    cells, groups = np.unique(np.floor(points[:, :2] / step).astype(int), axis=0, return_inverse=True)
    if len(cells) < 24:
        return 0, 0
    lower_z = np.full(len(cells), np.inf)
    np.minimum.at(lower_z, groups, points[:, 2])
    xy = (cells + 0.5) * step
    center = np.median(xy, axis=0)
    ref_width = max(1.0, min(np.ptp(xy, axis=0)))
    envelope = np.column_stack((xy, lower_z))

    def evaluate(pitch, roll):
        normal = rotation_for(pitch, roll)[2]
        projected = envelope[:, 0] * normal[0] + envelope[:, 1] * normal[1] + envelope[:, 2] * normal[2]
        contact = xy[projected <= projected.min() + cut_mm + min(0.15, step / 4)]
        area = len(contact) * step**2
        low, high = np.quantile(contact, [0.04, 0.96], axis=0)
        width, depth = high - low
        fraction = np.mean(contact < center, axis=0)
        balance = np.minimum(fraction, 1 - fraction).sum()
        distance = np.maximum(0, np.maximum(low - center, center - high)).sum()
        score = (area + 0.38 * width * depth + 0.01 * ref_width**2 * balance) / (1 + 0.012 * hypot(pitch, roll))
        return score - 0.08 * ref_width * distance, area

    base_score, base_area = evaluate(0, 0)
    best_score, best_area, pitch, roll = base_score, base_area, 0, 0
    max_angle = 18
    coarse = range(-max_angle, max_angle + 1, 2)
    for p in coarse:
        for r in coarse:
            if hypot(p, r) <= max_angle:
                score, area = evaluate(p, r)
                if score > best_score:
                    best_score, best_area, pitch, roll = score, area, p, r

    coarse_pitch, coarse_roll = pitch, roll
    for p_delta in range(-4, 5):
        for r_delta in range(-4, 5):
            p, r = coarse_pitch + p_delta / 2, coarse_roll + r_delta / 2
            if hypot(p, r) <= max_angle:
                score, area = evaluate(p, r)
                if score > best_score:
                    best_score, best_area, pitch, roll = score, area, p, r

    if best_score < base_score + 0.06 * base_area or best_area < base_area * 1.1:
        return 0, 0
    return pitch, roll
