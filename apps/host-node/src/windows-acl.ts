import { spawnSync } from "node:child_process";
import path from "node:path";

/**
 * Protects the complete Host data tree on Windows.
 *
 * Do not inherit the ACL from an arbitrary WHALE_DATA_DIR parent: custom paths
 * may be under shared locations (for example, a shared drive or temp folder).
 * Every existing entry receives a protected DACL containing only the current
 * user, LocalSystem and the local Administrators group. Reparse points are
 * rejected so the walk cannot silently escape the selected data tree.
 */
export function secureWindowsDataDirectory(rootDirectory: string): void {
  const root = path.resolve(rootDirectory);
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($env:WHALE_ACL_ROOT)
if (-not [IO.Directory]::Exists($root)) { throw 'Host data directory does not exist' }

$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($null -eq $currentSid) { throw 'Unable to resolve the current Windows user SID' }
$principals = @(
  $currentSid,
  [Security.Principal.SecurityIdentifier]::new('S-1-5-18'),
  [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
)

$pending = [Collections.Generic.Stack[string]]::new()
$pending.Push($root)
while ($pending.Count -gt 0) {
  $entryPath = $pending.Pop()
  $isDirectory = [IO.Directory]::Exists($entryPath)
  if ($isDirectory) {
    $item = [IO.DirectoryInfo]::new($entryPath)
  } else {
    $item = [IO.FileInfo]::new($entryPath)
  }
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw ('Reparse points are not allowed in the Host data tree: ' + $entryPath)
  }

  # Use .NET ACL APIs directly so Host does not depend on optional PowerShell modules.
  $acl = $item.GetAccessControl()
  # The previous owner has implicit permission to rewrite the DACL; transfer ownership too.
  $acl.SetOwner($currentSid)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($existingRule in @($acl.Access)) {
    [void]$acl.RemoveAccessRuleSpecific($existingRule)
  }

  $inheritance = [Security.AccessControl.InheritanceFlags]::None
  if ($item.PSIsContainer) {
    $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  }
  foreach ($sid in $principals) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
      $sid,
      [Security.AccessControl.FileSystemRights]::FullControl,
      $inheritance,
      [Security.AccessControl.PropagationFlags]::None,
      [Security.AccessControl.AccessControlType]::Allow
    )
    $acl.AddAccessRule($rule)
  }
  $item.SetAccessControl($acl)

  if ($isDirectory) {
    foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($entryPath)) {
      $pending.Push($child)
    }
  }
}
`;

  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(
    powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      env: { ...process.env, WHALE_ACL_ROOT: root },
    },
  );

  if (result.error || result.status !== 0) {
    const detail = result.error?.message || String(result.stderr || result.stdout || "").trim().slice(0, 500);
    throw new Error(
      "Unable to enforce a private Windows ACL on the WhaleChat data directory; refusing to start Host" +
      (detail ? ": " + detail : ""),
    );
  }
}
