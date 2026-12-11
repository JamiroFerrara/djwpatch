import m4l_builder as m
from m4l_builder import ParameterSpec
import json, sys

OUT = sys.argv[1]
d = m.MidiEffect("DJWCues", 480, 120)
for i in range(16):
    col, row = i % 8, i // 8
    x, y = 20 + col * 56, 16 + row * 52
    spec = ParameterSpec(name=f"CC {i}", shortname=f"CC{i}", parameter_type=0,
                         minimum=0, maximum=127, initial=0, initial_enable=1, integer_like=True)
    d.add_dial(f"cc{i}", f"cc{i}", [x, y, 48, 48], min_val=0, max_val=127, initial=0,
               shortname=f"CC{i}", unitstyle=0, parameter=spec)
d.build(OUT)
print("built", OUT)
print("parameters:", [p.name for p in getattr(d, "parameters", {}).values()] if isinstance(getattr(d, "parameters", None), dict) else getattr(d, "parameters", None))
