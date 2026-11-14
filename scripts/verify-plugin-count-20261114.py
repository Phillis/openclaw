import json,sys
d=json.load(sys.stdin)
p=d["plugins"]
loaded=len(p["loaded"]); failed=len(p.get("errors",[]))
print("loaded=%d failed=%d" % (loaded, failed))
sys.exit(0 if loaded>=16 and not failed and not p.get("unavailable") else 1)
