param([Parameter(Mandatory=$true)][string]$Source, [Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference = 'Stop'
$deskSource = (Resolve-Path -LiteralPath $Source).Path
$deskOutput = [IO.Path]::GetFullPath($Output)
Compress-Archive -LiteralPath $deskSource -DestinationPath $deskOutput -CompressionLevel Optimal -Force
