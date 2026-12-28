import { describe, expect, it } from 'vitest'
import {
  DEFAULT_AI_CONFIRM_COMMANDS,
  matchRestrictedCommands,
  normalizeConfirmCommands,
  parseConfirmCommandsInput
} from './ai-commands'

describe('受限命令校验与匹配', () => {
  it('规范化命令名列表并拒绝非法输入', () => {
    expect(normalizeConfirmCommands([' RM ', 'sudo', 'rm', 'Mkdir'])).toEqual([
      'rm',
      'sudo',
      'mkdir'
    ])
    expect(normalizeConfirmCommands([])).toEqual([])
    expect(normalizeConfirmCommands(['rm -rf'])).toBeUndefined()
    expect(normalizeConfirmCommands([''])).toBeUndefined()
    expect(normalizeConfirmCommands('rm' as unknown)).toBeUndefined()
  })

  it('按多种分隔符解析自由文本输入', () => {
    expect(parseConfirmCommandsInput('rm, sudo，mkdir\nchmod; rm bad/cmd')).toEqual({
      commands: ['rm', 'sudo', 'mkdir', 'chmod'],
      invalid: ['bad/cmd']
    })
  })

  it('准确识别普通命令、路径前缀、环境变量、管道与包装命令', () => {
    const rules = [...DEFAULT_AI_CONFIRM_COMMANDS]
    expect(matchRestrictedCommands('ls -la /tmp', rules)).toEqual([])
    expect(matchRestrictedCommands('echo rm sudo mkdir', rules)).toEqual([])
    expect(matchRestrictedCommands('cat format.txt inform.log', rules)).toEqual([])
    expect(matchRestrictedCommands('rm -rf /tmp/demo', rules)).toEqual(['rm'])
    expect(matchRestrictedCommands('/usr/bin/rm -f demo', rules)).toEqual(['rm'])
    expect(matchRestrictedCommands('FOO=1 BAR="a b" sudo -u root mkdir -p /opt/a', rules)).toEqual([
      'sudo',
      'mkdir'
    ])
    expect(matchRestrictedCommands('ls && rm a || mkdir b; /bin/rmdir c', rules)).toEqual([
      'rm',
      'mkdir',
      'rmdir'
    ])
    expect(matchRestrictedCommands('ls | xargs -n 1 rm -f', rules)).toEqual(['rm'])
    expect(matchRestrictedCommands('nohup env FOO=1 dd if=/dev/zero of=/tmp/x', rules)).toEqual([
      'dd'
    ])
  })

  it('识别命令替换、子 shell 与 find -exec', () => {
    const rules = ['rm', 'sudo', 'mkdir']
    expect(matchRestrictedCommands('echo $(rm -f /tmp/a)', rules)).toEqual(['rm'])
    expect(matchRestrictedCommands('echo "`mkdir /tmp/a`"', rules)).toEqual(['mkdir'])
    expect(matchRestrictedCommands("echo '$(rm -f /tmp/a)'", rules)).toEqual([])
    expect(matchRestrictedCommands('bash -lc "sudo rm -rf /tmp/a"', rules)).toEqual(['sudo', 'rm'])
    expect(matchRestrictedCommands("find /tmp -name '*.tmp' -exec rm -f {} +", rules)).toEqual([
      'rm'
    ])
  })
})
