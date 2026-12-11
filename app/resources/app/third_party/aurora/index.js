// The slice of aurora.js (npm "av" 0.4.9) that aac.js and alac.js need: the bit/byte stream classes and the Decoder
// base. Nothing else of aurora is used - no Asset/Player/devices/sources/demuxers (the app has its own MP4 demuxer in
// mp4-demux.js and drives the decoders packet by packet from mp4-decode.js). The `require('av')` lines inside aac/ and
// alac/ were rewritten to this file; that is the ONLY edit to aac.js (LGPL requires modifications to be marked - NOTICE.md).
exports.Base = require("./av/core/base");
exports.Buffer = require("./av/core/buffer");
exports.BufferList = require("./av/core/bufferlist");
exports.Stream = require("./av/core/stream");
exports.Bitstream = require("./av/core/bitstream");
exports.EventEmitter = require("./av/core/events");
exports.UnderflowError = require("./av/core/underflow");
exports.Decoder = require("./av/decoder");
exports.Demuxer = require("./av/demuxer");
