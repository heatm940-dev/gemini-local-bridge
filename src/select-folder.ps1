$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms

# Windows PowerShell 5.1 exposes the Vista shell dialog through WinForms.
# Use its folder mode to keep Explorer search, navigation and filesystem paths.
$open = New-Object Windows.Forms.OpenFileDialog
$owner = New-Object Windows.Forms.Form
try {
    $factory = $open.GetType().GetMethod('CreateVistaDialog', [Reflection.BindingFlags]'Instance,NonPublic')
    $interface = $factory.ReturnType
    $dialog = $factory.Invoke($open, $null)
    $options = $interface.GetMethod('SetOptions')
    $flags = [Enum]::ToObject($options.GetParameters()[0].ParameterType, 0x02000860)
    $options.Invoke($dialog, @($flags))
    $interface.GetMethod('SetTitle').Invoke($dialog, @('选择本地桥文件夹'))
    $owner.ShowInTaskbar = $false
    $owner.TopMost = $true
    $owner.Opacity = 0
    $owner.Show()
    $owner.Activate()
    $status = $interface.GetMethod('Show').Invoke($dialog, @($owner.Handle))
    if ($status -eq -2147023673) { return }
    [Runtime.InteropServices.Marshal]::ThrowExceptionForHR($status)
    $result = $interface.GetMethod('GetResult')
    $item = [object[]]@($null)
    $result.Invoke($dialog, $item)
    $shellItem = $result.GetParameters()[0].ParameterType.GetElementType()
    $display = $shellItem.GetMethod('GetDisplayName')
    $filePath = [Enum]::ToObject($display.GetParameters()[0].ParameterType, [uint32]2147844096)
    $arguments = [object[]]@($filePath, $null)
    $display.Invoke($item[0], $arguments)
    [Console]::Write($arguments[1])
} finally {
    $owner.Dispose()
    $open.Dispose()
}
