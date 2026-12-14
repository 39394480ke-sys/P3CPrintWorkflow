import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from bed_pose import auto_tilt, rotation_for


def box_surface():
    x, y = np.meshgrid(np.arange(-15, 16), np.arange(-20, 21))
    bottom = np.column_stack((x.ravel(), y.ravel(), np.zeros(x.size)))
    return np.vstack((bottom, bottom + (0, 0, 58)))


points = box_surface()
assert auto_tilt(points, 70, 1) == (0, 0)

tilted = points @ rotation_for(-8, 4)
pitch, roll = auto_tilt(tilted, 70, 1)
restored = tilted[:len(tilted)//2] @ rotation_for(pitch, roll).T
assert np.ptp(restored[:, 2]) < 1.2, (pitch, roll, np.ptp(restored[:, 2]))
assert auto_tilt(tilted, 70, 0) == (0, 0)
print("Bed pose tests passed")
