import json, sys
sys.dont_write_bytecode = True  # never leave __pycache__ next to core.py
# usage: python -I -X utf8 scripts/golden.py <dir containing core.py> > test/golden.json
sys.path.insert(0, sys.argv[1])
from core import render

T = lambda id, title, minutes, **kw: dict(id=id, title=title, minutes=minutes, status=kw.pop('status', 'todo'), **kw)
cases = [
  dict(name="basic fits / does not fit / done skipped", minutes=60, start=0, now=600, factor=1.0, machine=None,
       tasks=[T("T1","写引言",30), T("T2","跑实验",60), T("T3","已完成",5,status="done")]),
  dict(name="remaining overrides minutes", minutes=30, start=100, now=400, factor=1.0, machine=None,
       tasks=[T("A","task a",40,remaining=12.5)]),
  dict(name="safety factor", minutes=10, start=0, now=0, factor=1.5, machine=None,
       tasks=[T("A","a",6), T("B","b",7)]),
  dict(name="machine queued, no info", minutes=60, start=0, now=0, factor=1.0, machine=None,
       tasks=[T("M","train",10,machine=20)]),
  dict(name="machine running / queued behind / ready", minutes=45, start=0, now=300, factor=1.0,
       machine=dict(running="M1", left=5, ready=["M3"]),
       tasks=[T("M1","run1",2,machine=30), T("M2","run2",3,machine=20), T("M3","run3",4,machine=10), T("H","hand",8)]),
  dict(name="overdue clamps clock", minutes=1, start=0, now=3600, factor=1.0, machine=None,
       tasks=[T("A","a",0), T("B","b",1)]),
  dict(name="g formatting", minutes=100000, start=0, now=0.5, factor=1.0, machine=None,
       tasks=[T("a","third",1/3), T("b","big",12345), T("c","tiny",0.0001), T("d","tinier",0.00001234), T("e","hundred",100), T("f","2.50",2.50), T("g","1e6",1e6), T("h","9999.6",9999.6)]),
  dict(name="hours over 99 and fractional seconds", minutes=6000.99, start=0, now=0, factor=1.0, machine=None, tasks=[]),
]
out = []
for c in cases:
    out.append(dict(c, expected=render(c['minutes'], c['start'], c['tasks'], c['factor'], c['now'], c['machine'])))
json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
