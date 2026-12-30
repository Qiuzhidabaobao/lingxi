// Uncompressed RGGB sensor ramp. All tags and samples are generated in memory.
module.exports = function syntheticDng({ width = 160, height = 120, orientation = 1 } = {}) {
  const pixels = 1024
  const data = Buffer.alloc(pixels + width * height * 2)
  data.write('II')
  data.writeUInt16LE(42, 2)
  data.writeUInt32LE(8, 4)
  let count = 0, extra = 512
  function tag(id, type, value) {
    const offset = 10 + 12 * count++
    const bytes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8][type]
    const items = typeof value === 'string' ? [...Buffer.from(value + '\0')] : [value].flat()
    const size = items.length * Math.min(bytes, 4)
    data.writeUInt16LE(id, offset)
    data.writeUInt16LE(type, offset + 2)
    data.writeUInt32LE(size / bytes, offset + 4)
    let pos = offset + 8
    if (size > 4) {
      data.writeUInt32LE(extra, pos)
      pos = extra
      extra += (size + 3) & ~3
    }
    for (const item of items) {
      if (type === 10) data.writeInt32LE(item, pos)
      else data.writeUIntLE(item, pos, Math.min(4, bytes))
      pos += Math.min(4, bytes)
    }
  }
  tag(254, 4, 0)
  tag(256, 4, width)
  tag(257, 4, height)
  tag(258, 3, 16)
  tag(259, 3, 1)
  tag(262, 3, 32803)
  tag(271, 2, 'Synthetic')
  tag(272, 2, 'Ramp-16')
  tag(273, 4, pixels)
  tag(274, 3, orientation)
  tag(277, 3, 1)
  tag(278, 4, height)
  tag(279, 4, width * height * 2)
  tag(284, 3, 1)
  tag(33421, 3, [2, 2])
  tag(33422, 1, [0, 1, 1, 2])
  tag(33434, 5, [1, 160])
  tag(33437, 5, [56, 10])
  tag(34855, 3, 400)
  tag(37386, 5, [35, 1])
  tag(50706, 1, [1, 4, 0, 0])
  tag(50707, 1, [1, 1, 0, 0])
  tag(50708, 2, 'Synthetic Ramp-16')
  tag(50710, 1, [0, 1, 2])
  tag(50711, 3, 1)
  tag(50714, 3, 64)
  tag(50717, 4, 65535)
  tag(50721, 10, [32405, -15371, -4985, -9693, 18760, 415, 556, -2040, 10572].flatMap(v => [v, 10000]))
  tag(50728, 5, [1, 2, 1, 1, 2, 3])
  tag(50778, 3, 21)
  data.writeUInt16LE(count, 8)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const scale = (x & 1) + (y & 1)
    const sample = [x / width / 2, (x / width + y / height) / 2, y / height * 2 / 3][scale]
    data.writeUInt16LE(64 + Math.round(56000 * sample), pixels + 2 * (y * width + x))
  }
  return data
}
