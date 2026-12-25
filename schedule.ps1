param([ValidateSet('Install','Check','Disable','Run')][string]$Mode='Check')
$ErrorActionPreference='Stop'
$name='ResearchHub-LocalMaintenance'
$node=(Get-Command node.exe).Source
$hub=Join-Path $PSScriptRoot 'hub.mjs'
$ps=(Get-Command pwsh.exe).Source
$arguments='-NoProfile -NonInteractive -WindowStyle Hidden -Command "& ''{0}'' ''{1}'' maintenance; exit $LASTEXITCODE"' -f $node.Replace("'","''"),$hub.Replace("'","''")
$existing=Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing -and ($existing.Actions.Count -ne 1 -or $existing.Actions[0].Execute -ne $ps -or $existing.Actions[0].Arguments -ne $arguments)) {
  throw 'Task already exists with a different action. No changes made.'
}
if ($Mode -eq 'Install') {
  if(!$existing){
    $user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    $action=New-ScheduledTaskAction -Execute $ps -Argument $arguments -WorkingDirectory $PSScriptRoot
    $trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).AddHours(1) -RepetitionInterval (New-TimeSpan -Hours 1)
    $principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Research Hub 本地索引及资料复核，不联网，不启动模型对话。' | Out-Null
  }else{ Enable-ScheduledTask -TaskName $name | Out-Null }
}
if ($Mode -eq 'Disable') { Disable-ScheduledTask -TaskName $name | Out-Null }
if ($Mode -in @('Run','Install')) {
  $before=(Get-ScheduledTaskInfo -TaskName $name).LastRunTime
  Start-ScheduledTask -TaskName $name
  $until=(Get-Date).AddSeconds(50)
  do {
    Start-Sleep -Milliseconds 500
    $info=Get-ScheduledTaskInfo -TaskName $name
    $task=Get-ScheduledTask -TaskName $name
  } while (($info.LastRunTime -le $before -or $task.State -eq 'Running') -and (Get-Date) -lt $until)
  if ($info.LastRunTime -le $before -or $info.LastTaskResult -ne 0) { throw "Maintenance not confirmed: $($info.LastTaskResult)" }
}
Get-ScheduledTask -TaskName $name | Select-Object TaskName,State
Get-ScheduledTaskInfo -TaskName $name | Format-List LastRunTime,LastTaskResult,NextRunTime
