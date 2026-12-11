
import Live

from .Envelope import Envelope
from .Interface import Interface


class Clip(Interface):
    @staticmethod
    def serialize_clip(clip):
        if clip is None:
            return None

        clip_id = Interface.save_obj(clip)
        return {
            "id": clip_id,
            "name": clip.name,
            "color": clip.color,
            "color_index": clip.color_index,
            "is_audio_clip": clip.is_audio_clip,
            "is_midi_clip": clip.is_midi_clip,
            "start_time": clip.start_time,
            "end_time": clip.end_time,
            "muted": clip.muted,
        }

    def __init__(self, c_instance, socket):
        super().__init__(c_instance, socket)

    # djwf: Live's enums stay ints on the wire (warp, launch, monitoring and pan modes): the app was built on them

    def get_notes(
        self, ns, from_time=0, from_pitch=0, time_span=99999999999999, pitch_span=128
    ):
        return ns.get_notes(from_time, from_pitch, time_span, pitch_span)

    def get_notes_extended(
        self, ns, from_time=0, from_pitch=0, time_span=99999999999999, pitch_span=128
    ):
        # from_time/time_span must be doubles - Live's C++ binding for
        # get_notes_extended is strict about int vs. double and rejects int
        # arguments here (unlike get_notes above, which accepts either).
        # Whole-number values are especially common for arrangement-view
        # clips (which tend to start on whole-beat boundaries), and both the
        # defaults above and any caller-supplied value arriving as a JSON
        # integer would otherwise be passed through as a Python int.
        return self._serialize_midi_notes(
            ns.get_notes_extended(
                from_pitch, pitch_span, float(from_time), float(time_span)
            )
        )

    def get_selected_notes_extended(self, ns):
        return self._serialize_midi_notes(ns.get_selected_notes_extended())

    def automation_envelope(self, ns, parameter_id):
        return Envelope.serialize_envelope(
            ns.automation_envelope(Interface.get_obj(parameter_id))
        )

    def create_automation_envelope(self, ns, parameter_id):
        return Envelope.serialize_envelope(
            ns.create_automation_envelope(Interface.get_obj(parameter_id))
        )

    def clear_envelope(self, ns, parameter_id):
        ns.clear_envelope(Interface.get_obj(parameter_id))

    def _serialize_midi_notes(self, midi_note_vector):
        return [
            {
                "duration": note.duration,
                "mute": note.mute,
                "note_id": note.note_id,
                "pitch": note.pitch,
                "probability": note.probability,
                "release_velocity": note.release_velocity,
                "start_time": note.start_time,
                "velocity": note.velocity,
                "velocity_deviation": note.velocity_deviation,
            }
            for note in midi_note_vector
        ]

    def apply_note_modifications(self, ns, notes):
        # Same int-vs-double issue as get_notes_extended above.
        existing_notes = ns.get_notes_extended(0, 128, 0.0, 99999999999999.0)
        existing_notes_map = {note.note_id: note for note in existing_notes}

        for modified_note_data in notes:
            note_id = modified_note_data.get("note_id")
            if note_id is None:
                raise ValueError(
                    "The note_id parameter is required to modify the note."
                )
            if note_id in existing_notes_map:
                note_to_update = existing_notes_map[note_id]
                for key, value in modified_note_data.items():
                    if key != "note_id" and hasattr(note_to_update, key):
                        setattr(note_to_update, key, value)

        return ns.apply_note_modifications(existing_notes)

    def get_warp_markers(self, ns):
        dict_markers = []
        for warp_marker in ns.warp_markers:
            dict_markers.append(
                {
                    "beat_time": warp_marker.beat_time,
                    "sample_time": warp_marker.sample_time,
                }
            )
        return dict_markers

    def warp_probe(self, ns):
        import Live
        wm = list(ns.warp_markers)
        return {
            "count": len(wm),
            "elem_type": str(type(wm[0])) if wm else None,
            "clip_mod": sorted([n for n in dir(Live.Clip) if "arp" in n.lower()]),
        }

    def add_warp_marker_js(self, ns, beat_time, sample_time):
        import Live
        WM = getattr(Live.Clip, "WarpMarker", None)
        attempts = []
        ctors = []
        if WM is not None:
            ctors.append(("WM(b,s)", lambda: WM(beat_time, sample_time)))
            ctors.append(("WM(kw)", lambda: WM(beat_time=beat_time, sample_time=sample_time)))
            ctors.append(("WM()", lambda: WM()))
        ctors.append(("elemtype(b,s)", lambda: type(list(ns.warp_markers)[0])(beat_time, sample_time)))
        for name, mk in ctors:
            try:
                m = mk()
                try:
                    if abs(m.beat_time - beat_time) > 1e-9:
                        m.beat_time = beat_time
                    if abs(m.sample_time - sample_time) > 1e-9:
                        m.sample_time = sample_time
                except Exception:
                    pass
                if abs(m.beat_time - beat_time) > 1e-9 or abs(m.sample_time - sample_time) > 1e-9:
                    attempts.append(name + ": constructed but values wrong")
                    continue
                ns.add_warp_marker(m)
                return "ok via " + name
            except Exception as e:
                attempts.append(name + ": " + str(e))
        raise Exception("all ctors failed: " + " | ".join(attempts))

    def sample_probe(self, ns):
        out = {}
        smp = getattr(ns, "sample", None)
        out["has_sample"] = smp is not None
        if smp is None:
            return out
        out["dir"] = sorted([n for n in dir(smp) if not n.startswith("_")])
        for p in ("start_marker", "end_marker", "length", "sample_rate", "file_path", "warping", "gain", "beats_granulation_resolution", "slicing_sensitivity"):
            try:
                out[p] = getattr(smp, p)
            except Exception as e:
                out[p] = "ERR:" + str(e)
        return out

    def set_sample_prop_js(self, ns, prop, value):
        smp = getattr(ns, "sample", None)
        if smp is None:
            raise Exception("clip has no sample object")
        setattr(smp, prop, value)
        return getattr(smp, prop)

    def _walk_js(self, ns, path):
        import Live
        parts = [p for p in str(path or "").split(".") if p]
        cur = Live if (parts and parts[0] == "Live") else ns
        if parts and parts[0] == "Live":
            parts = parts[1:]
        for p in parts:
            cur = getattr(cur, p)
        return cur

    def dir_js(self, ns, path=""):
        cur = self._walk_js(ns, path)
        return {"type": str(type(cur)), "repr": str(cur)[:300], "dir": sorted(dir(cur))}

    def get_path_js(self, ns, path):
        v = self._walk_js(ns, path)
        if isinstance(v, (int, float, bool, str)) or v is None:
            return v
        return {"type": str(type(v)), "repr": str(v)[:300]}

    def set_path_js(self, ns, path, value):
        parts = [p for p in str(path).split(".") if p]
        parent = self._walk_js(ns, ".".join(parts[:-1]))
        setattr(parent, parts[-1], value)
        v = getattr(parent, parts[-1])
        if isinstance(v, (int, float, bool, str)) or v is None:
            return v
        return str(v)[:300]

    def set_notes(self, ns, notes):
        return ns.set_notes(tuple(notes))

    def replace_selected_notes(self, ns, notes):
        return ns.replace_selected_notes(tuple(notes))
