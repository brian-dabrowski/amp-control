param(
    [ValidateSet('read','setup','test-write','test-read','test-delete')]
    [string] $Operation = 'read',
    [string] $ControllerKey,
    [string] $TestTarget
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
try {
    if ($Operation.StartsWith('test-')) {
        if ($ControllerKey -or $TestTarget -cnotmatch '^AMP-Control\.Test/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$') {
            throw 'WINDOWS_CREDENTIAL_INVALID'
        }
        $target = $TestTarget
    } else {
        if ($TestTarget -or $ControllerKey -cnotmatch '^[a-f0-9]{64}$') { throw 'WINDOWS_CREDENTIAL_INVALID' }
        $target = "AMP-Control/$ControllerKey"
    }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace AmpControl {
    public sealed class Secret {
        public string Username;
        public string Password;
        public uint Persist;
    }
    public static class CredentialStore {
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        private struct Credential {
            public uint Flags, Type;
            public string TargetName, Comment;
            public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
            public uint CredentialBlobSize;
            public IntPtr CredentialBlob;
            public uint Persist, AttributeCount;
            public IntPtr Attributes;
            public string TargetAlias, UserName;
        }
        [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool ReadNative(string target, uint type, uint flags, out IntPtr value);
        [DllImport("advapi32.dll", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool WriteNative(ref Credential value, uint flags);
        [DllImport("advapi32.dll", EntryPoint="CredDeleteW", CharSet=CharSet.Unicode, SetLastError=true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool DeleteNative(string target, uint type, uint flags);
        [DllImport("advapi32.dll")]
        private static extern void CredFree(IntPtr value);
        private static readonly Encoding Unicode = new UnicodeEncoding(false, false, true);
        public static Secret Read(string target) {
            IntPtr pointer;
            if (!ReadNative(target, 1, 0, out pointer)) {
                if (Marshal.GetLastWin32Error() == 1168) return null;
                throw new InvalidOperationException("WINDOWS_CREDENTIAL_READ_FAILED");
            }
            byte[] bytes = null;
            Credential value = new Credential();
            try {
                value = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
                if (value.Type != 1 || value.TargetName != target || value.CredentialBlobSize == 0 ||
                    value.CredentialBlobSize > 2560 || value.CredentialBlobSize % 2 != 0 || value.CredentialBlob == IntPtr.Zero ||
                    String.IsNullOrEmpty(value.UserName) || value.UserName.Length > 513)
                    throw new InvalidOperationException("WINDOWS_CREDENTIAL_INVALID");
                bytes = new byte[value.CredentialBlobSize];
                Marshal.Copy(value.CredentialBlob, bytes, 0, bytes.Length);
                return new Secret { Username=value.UserName, Password=Unicode.GetString(bytes), Persist=value.Persist };
            } finally {
                if (bytes != null) {
                    Array.Clear(bytes, 0, bytes.Length);
                    Marshal.Copy(bytes, 0, value.CredentialBlob, bytes.Length);
                }
                CredFree(pointer);
            }
        }
        public static void WriteNew(string target, string username, string password, uint persist) {
            if (String.IsNullOrEmpty(username) || username.Length > 513 || username.IndexOf('\0') >= 0 ||
                String.IsNullOrEmpty(password) || Unicode.GetByteCount(password) > 2560 || (persist != 1 && persist != 2))
                throw new InvalidOperationException("WINDOWS_CREDENTIAL_INVALID");
            // Leave existing credentials in place.
            if (Read(target) != null) throw new InvalidOperationException("WINDOWS_CREDENTIAL_CONFLICT");
            byte[] bytes = Unicode.GetBytes(password);
            IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
            try {
                Marshal.Copy(bytes, 0, blob, bytes.Length);
                Credential value = new Credential { Type=1, TargetName=target, UserName=username,
                    Comment="AMP Control local credentials", CredentialBlobSize=(uint)bytes.Length,
                    CredentialBlob=blob, Persist=persist };
                if (!WriteNative(ref value, 0)) throw new InvalidOperationException("WINDOWS_CREDENTIAL_WRITE_FAILED");
            } finally {
                Array.Clear(bytes, 0, bytes.Length);
                Marshal.Copy(bytes, 0, blob, bytes.Length);
                Marshal.FreeHGlobal(blob);
            }
        }
        public static void DeleteTest(string target) {
            if (!target.StartsWith("AMP-Control.Test/", StringComparison.Ordinal))
                throw new InvalidOperationException("WINDOWS_CREDENTIAL_INVALID");
            if (!DeleteNative(target, 1, 0) && Marshal.GetLastWin32Error() != 1168)
                throw new InvalidOperationException("WINDOWS_CREDENTIAL_WRITE_FAILED");
        }
    }
}
'@
    if ($Operation -eq 'test-delete') {
        [AmpControl.CredentialStore]::DeleteTest($target)
        @{ok=$true} | ConvertTo-Json -Compress
        exit 0
    }
    $existing = [AmpControl.CredentialStore]::Read($target)
    if ($Operation -eq 'setup') {
        if ([Console]::IsInputRedirected) { throw 'WINDOWS_CREDENTIAL_INVALID' }
        if ($null -ne $existing) { throw 'WINDOWS_CREDENTIAL_CONFLICT' }
        $username = Read-Host 'AMP username'
        $securePassword = Read-Host 'AMP password' -AsSecureString
        $pointer = [IntPtr]::Zero
        try {
            $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
            $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
            [AmpControl.CredentialStore]::WriteNew($target, $username, $password, 2)
            $verified = [AmpControl.CredentialStore]::Read($target)
            if ($verified.Username -cne $username -or $verified.Password -cne $password -or $verified.Persist -ne 2) {
                throw 'WINDOWS_CREDENTIAL_WRITE_FAILED'
            }
            Write-Output 'AMP credentials stored in Windows Credential Manager.'
        } finally {
            if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
            if ($securePassword) { $securePassword.Dispose() }
        }
    } elseif ($Operation -eq 'test-write') {
        if (![Console]::IsInputRedirected) { throw 'WINDOWS_CREDENTIAL_INVALID' }
        $characters = New-Object char[] 16385
        $count = 0
        while ($count -lt $characters.Length) {
            $read = [Console]::In.Read($characters,$count,$characters.Length-$count)
            if ($read -eq 0) { break }
            $count += $read
        }
        if ($count -eq 0 -or $count -eq $characters.Length) { throw 'WINDOWS_CREDENTIAL_INVALID' }
        $inputObject = (-join $characters[0..($count-1)]) | ConvertFrom-Json
        [Array]::Clear($characters,0,$characters.Length)
        if ($inputObject.username -isnot [string] -or $inputObject.password -isnot [string]) { throw 'WINDOWS_CREDENTIAL_INVALID' }
        $persist = 1
        if ($null -ne $existing) {
            if ($existing.Username -cne $inputObject.username -or $existing.Password -cne $inputObject.password -or $existing.Persist -ne $persist) {
                throw 'WINDOWS_CREDENTIAL_CONFLICT'
            }
        } else {
            [AmpControl.CredentialStore]::WriteNew($target,$inputObject.username,$inputObject.password,$persist)
        }
        $verified = [AmpControl.CredentialStore]::Read($target)
        if ($verified.Username -cne $inputObject.username -or $verified.Password -cne $inputObject.password -or $verified.Persist -ne $persist) {
            throw 'WINDOWS_CREDENTIAL_WRITE_FAILED'
        }
        @{ok=$true; verified=$true; persistence=$persist} | ConvertTo-Json -Compress
    } else {
        if ($null -eq $existing) { throw 'WINDOWS_CREDENTIAL_MISSING' }
        if ($Operation -eq 'read' -and $existing.Persist -ne 2) { throw 'WINDOWS_CREDENTIAL_INVALID' }
        if (![Console]::IsOutputRedirected) { throw 'WINDOWS_CREDENTIAL_READ_FAILED' }
        @{username=$existing.Username; password=$existing.Password} | ConvertTo-Json -Compress
    }
} catch {
    $message = $_.Exception.GetBaseException().Message
    $allowed = @('WINDOWS_CREDENTIAL_MISSING','WINDOWS_CREDENTIAL_INVALID','WINDOWS_CREDENTIAL_CONFLICT',
        'WINDOWS_CREDENTIAL_READ_FAILED','WINDOWS_CREDENTIAL_WRITE_FAILED')
    if ($message -notin $allowed) { $message = 'WINDOWS_CREDENTIAL_READ_FAILED' }
    @{error=$message} | ConvertTo-Json -Compress
    exit 1
}
