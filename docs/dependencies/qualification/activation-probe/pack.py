"""Package the local diagnostics extension for installation as a normal VSIX."""
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

source = Path(__file__).resolve().parent
manifest = """<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Id="pgsafe-qualification-probe" Version="0.0.1" Publisher="pgsafe-qualification" Language="en-US" />
    <DisplayName>PGSAFE qualification diagnostics</DisplayName>
    <Description>Local acceptance test diagnostics.</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.85.0" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" /></Assets>
</PackageManifest>
"""
types = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".cjs" ContentType="application/octet-stream" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
"""
with ZipFile(sys.argv[1], "x", compression=ZIP_DEFLATED) as package:
    package.writestr("extension.vsixmanifest", manifest)
    package.writestr("[Content_Types].xml", types)
    for name in ("package.json", "probe.cjs"):
        package.write(source / name, "extension/" + name)
