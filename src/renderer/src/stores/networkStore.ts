import { create } from 'zustand'

interface NetworkState {
  rxBytes: number
  txBytes: number
  rxSpeed: number // bytes per second
  txSpeed: number // bytes per second
  addRx: (bytes: number) => void
  addTx: (bytes: number) => void
  updateSpeed: () => void
}

// 累计值放在模块作用域：addRx/addTx 位于终端输出热路径上，
// 若每个数据块都 set() 会让订阅整个 store 的组件每秒重渲染上百次。
let totalRx = 0
let totalTx = 0
let lastRx = 0
let lastTx = 0

export const useNetworkStore = create<NetworkState>((set) => ({
  rxBytes: 0,
  txBytes: 0,
  rxSpeed: 0,
  txSpeed: 0,

  // 热路径只累加、不触发订阅者重渲染。
  addRx: (bytes) => {
    totalRx += bytes
  },
  addTx: (bytes) => {
    totalTx += bytes
  },

  // 由下面的 1 秒定时器统一提交，状态每秒最多变化一次。
  updateSpeed: () => {
    const rxSpeed = totalRx - lastRx
    const txSpeed = totalTx - lastTx
    lastRx = totalRx
    lastTx = totalTx
    set({ rxBytes: totalRx, txBytes: totalTx, rxSpeed, txSpeed })
  }
}))

// 定时计算每秒网速
setInterval(() => {
  useNetworkStore.getState().updateSpeed()
}, 1000)

/** 格式化网速为易读单位 (B/s, KB/s, MB/s) */
export function formatSpeed(bytesPerSec: number): string {
  if (bytesPerSec === 0) return '0 B/s'
  const k = 1024
  const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  const i = Math.floor(Math.log(bytesPerSec) / Math.log(k))
  return parseFloat((bytesPerSec / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i]
}
