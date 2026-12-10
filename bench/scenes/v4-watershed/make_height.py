"""Procedural watershed source, independent of the public DEM used for validation."""
import sys

import numpy as np


def catchment():
    z, x = np.mgrid[-1280:1281:10, -1280:1281:10]
    u, v = x / 1280, z / 1280
    river = u - .12*np.sin(4*v)
    across = 1 - np.exp(-np.square(river/.38))
    foothills = 85*np.sin(7*u+3*v) + 66*np.cos(10*u-5*v) + 34*np.sin(22*u+8*v) + 24*np.cos(17*u-19*v)
    ribs = 27*np.sin(37*u+21*v) * np.cos(25*v) + 9*np.sin(79*u+47*v)
    lake = 44*np.exp(-np.square(river/.14)-np.square((v-.19)/.19))
    return 2070 - 109*v + across*(425 + .58*foothills + .46*ribs) - lake + 13*np.sin(11*v+4*u)


if __name__ == "__main__":
    np.save(sys.argv[1], catchment())
