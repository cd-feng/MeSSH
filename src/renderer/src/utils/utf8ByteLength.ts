/**
 * 计算字符串的 UTF-8 字节长度。
 *
 * 终端流量统计位于热路径上：早期实现对每个数据块执行 `new Blob([data]).size`，
 * 每次统计都会分配对象。这里改为直接扫描码点，零分配。
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)

    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // 高代理项：与后续低代理项组成一个补充平面码点，合计 4 字节；孤立代理项按 3 字节兜底。
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }

  return bytes
}
