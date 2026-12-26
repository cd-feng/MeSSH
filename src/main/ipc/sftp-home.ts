/**
 * SFTP 起始目录解析。
 *
 * 打开文件管理时希望默认落在**登录用户的主目录**（root → `/root`，普通用户 → `/home/<user>`）。
 * 取法是在 SFTP 子系统的**服务端**执行 `realpath('.')`：sshd 在启动子系统前会 chdir 到用户主目录
 * （chroot 场景则是 chroot 根），因此 `.` 的规范化绝对路径就是该用户在其可见文件系统里的主目录。
 * 这比解析 `/etc/passwd` 或在 shell 里 `echo $HOME` 更可靠——后者可能与 SFTP 的可见范围不一致。
 *
 * 但服务端返回值不受我们控制（chroot、非 OpenSSH 实现、异常返回都可能出现），
 * 因此统一经此函数规整，任何不可用的情况都退回根目录。
 */

/** 无法确定主目录时的兜底目录 */
export const SFTP_FALLBACK_PATH = '/'

/**
 * 把 `realpath('.')` 的原始返回值规整成可用的绝对路径。
 *
 * 接受的情况：去空白后是以 `/` 开头的绝对路径（去掉末尾多余的 `/`）。
 * 其余一律退回 `/`，避免把 `~`、相对路径或空串当成目录去 `readdir`。
 */
export function resolveSftpHomePath(realPath: unknown): string {
  if (typeof realPath !== 'string') return SFTP_FALLBACK_PATH

  const trimmed = realPath.trim()
  if (!trimmed.startsWith('/')) return SFTP_FALLBACK_PATH

  // 去掉末尾斜杠（根目录本身除外），后续拼接子项路径才不会出现双斜杠
  const normalized = trimmed.replace(/\/+$/, '')
  return normalized === '' ? SFTP_FALLBACK_PATH : normalized
}
