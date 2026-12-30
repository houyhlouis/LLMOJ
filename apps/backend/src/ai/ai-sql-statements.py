"""Collect the operators' read-only SQL without launching programs or opening a database."""
import json
from pathlib import Path
import runpy
import sys
from types import SimpleNamespace

deploy = Path(__file__).resolve().parents[4] / 'deploy'
inventory = runpy.run_path(str(deploy / 'backup_inventory.py'))
tables = set(sys.argv[1:])
statements = {}


def record(sql):
    assert sql.startswith(('SELECT ', 'SHOW ')), sql
    caller = sys._getframe(2)
    if caller.f_code.co_name in ('check', 'requires'):
        caller = caller.f_back
    statements.setdefault(sql, f'{Path(caller.f_code.co_filename).name}:{caller.f_lineno}')


def rows(sql):
    record(sql)
    if sql.startswith('SHOW '):
        return [['present']]
    if sql.startswith('SELECT COUNT('):
        return [['0', '0']]
    return []


def query(sql, database=None):
    record(sql)
    return '1' if 'FROM information_schema.' in sql else '0'


def command(args):
    sql = args[-1]
    record(sql)
    answer = '\n'.join(sorted(tables)) if sql == 'SHOW TABLES' else ('0\t0\t0' if 'COUNT(IF' in sql else '0')
    return SimpleNamespace(returncode=0, stdout=answer)


# This path need not exist. It represents an older installation with no
# optional readers and an empty restore, so all compatibility checks apply.
empty = Path(__file__).with_name('absent-installation')
verifier = SimpleNamespace(rows=rows, table_names=tables, directory=empty, result=SimpleNamespace(inventory={}),
                           add=lambda *_: None)
reader = inventory['Inventory'](verifier, {}, lambda en, _: en)
reader.collect()
reader.pinned_receipts('example', [{'id': 'example', 'digest': '0' * 64}], 'datetime')
upgrade = runpy.run_path(str(deploy / 'upgrade.py'))
upgrade['Upgrade'].assert_drained(SimpleNamespace(sql=query))
upgrade['Upgrade'].assert_safe_downgrade(SimpleNamespace(sql=query, manifest={}, role='all', root=empty, backup=empty))
doctor = runpy.run_path(str(deploy / 'doctor.py'))
doctor['Doctor'](empty, SimpleNamespace(run=command)).storage_inventory('', 'example')
verify = runpy.run_path(str(deploy / 'verify-backup.py'))
verifier.result.keys = {key: verify['KeyCoverage']() for key in ('ai', 'twoFactor')}
verifier.strict = False
verifier.node = lambda: None
verify['Verifier'].keys(verifier)
print(json.dumps([[where, sql] for sql, where in statements.items()]))
