"""从已纳入 Git 的运行时文件生成可安装的 VSIX。"""
import json
from pathlib import Path
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile
from xml.etree import ElementTree

root = Path(__file__).resolve().parents[1]
meta = json.loads((root / 'package.json').read_text())
manifest = ElementTree.parse(root / 'extension.vsixmanifest').find('.//{*}Identity')
if (manifest.get('Publisher'), manifest.get('Id'), manifest.get('Version')) != (
    meta['publisher'], meta['name'], meta['version']
):
    raise ValueError('扩展清单与 package.json 的身份不一致')

tracked = subprocess.check_output(['git', 'ls-files', '-z', '--', 'src'], cwd=root)
runtime = [name.decode() for name in tracked.split(b'\0') if name]
if meta['main'].removeprefix('./') not in runtime:
    raise ValueError('请先把扩展入口加入 Git 索引')
target = root / 'dist' / f"{meta['name']}-{meta['version']}.vsix"
target.parent.mkdir(exist_ok=True)
with ZipFile(target, 'w', compression=ZIP_DEFLATED) as archive:
    for name in ['[Content_Types].xml', 'extension.vsixmanifest']:
        archive.write(root / name, name)
    for name in ['package.json', 'README.md', *runtime]:
        archive.write(root / name, 'extension/' + name)
print(target.name)
