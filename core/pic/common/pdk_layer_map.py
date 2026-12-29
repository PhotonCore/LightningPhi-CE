#!/usr/bin/env python3
"""每个 PDK 一份图层对应与最小特征 / 间隙约束（设计 docs/design/pdk-selection-and-siepic.md §5.3）。

模板与求解器只用逻辑层名；层号与规则值按 PDK 从 pdk_layer_maps.json 取（单一来源，纯标准库，不依赖 klayout / gdsfactory）。
没有这层的工艺（layers 值为 null）取层时抛 LayerNotInPdk，由调用方拒绝并说明，不静默套用别的层号。
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, "pdk_layer_maps.json")
GENERIC = "generic"


class LayerNotInPdk(KeyError):
    pass


def _doc():
    with open(PATH, encoding="utf-8") as f:
        return json.load(f)


def pdk_ids():
    return sorted(_doc()["pdks"])


class LayerMap:
    def __init__(self, pdk_id, ent):
        self.pdk = pdk_id
        self.description = ent.get("description", "")
        self._layers = {k: (tuple(v) if v is not None else None) for k, v in ent["layers"].items()}
        self._rules = ent.get("rules", {})
        self.pair_rules = list(ent.get("pair_rules", []))
        self.unenforced = list((ent.get("unenforced") or {}).get("layers", []))
        self.source = ent.get("source", {})

    def names(self):
        return sorted(self._layers)

    def has(self, name):
        return self._layers.get(name) is not None

    def layer(self, name):
        """逻辑层名 -> (层号, 数据类型)；该工艺没有这层 / 名字未知 -> LayerNotInPdk。"""
        if name not in self._layers:
            raise LayerNotInPdk("逻辑层 %s 不在 %s 的图层表里" % (name, self.pdk))
        v = self._layers[name]
        if v is None:
            raise LayerNotInPdk("PDK %s 没有 %s 层" % (self.pdk, name))
        return v

    def layers(self, only_present=True):
        return {k: v for k, v in self._layers.items() if v is not None or not only_present}

    def rules(self, name, task_min_feature_um=None):
        """(最小线宽, 最小间距)（µm）。没有规则值（DRC 不检查）-> None；规则取任务值而没给 task_min_feature_um -> ValueError。"""
        self.layer(name)
        r = self._rules.get(name)
        if r is None:
            return None
        if r == "task":
            if task_min_feature_um is None:
                raise ValueError("%s 的 %s 规则取任务的 min_feature_nm，调用方没给" % (self.pdk, name))
            return (float(task_min_feature_um), float(task_min_feature_um))
        return (float(r[0]), float(r[1]))

    def min_feature_um(self, name="WG", task_min_feature_um=None):
        r = self.rules(name, task_min_feature_um)
        return None if r is None else max(r)

    def layer_name_of(self, ld):
        """层号 -> 逻辑层名（多个同号时取字典序首个；未知 -> None）。"""
        ld = tuple(ld)
        for k in sorted(self._layers):
            if self._layers[k] == ld:
                return k
        return None


def load(pdk_id=GENERIC):
    d = _doc()["pdks"]
    if pdk_id not in d:
        raise KeyError("没有 PDK %s 的图层表（已有：%s）" % (pdk_id, ", ".join(sorted(d))))
    return LayerMap(pdk_id, d[pdk_id])


if __name__ == "__main__":
    import sys
    for p in (sys.argv[1:] or pdk_ids()):
        m = load(p)
        print(json.dumps({"pdk": p, "layers": {k: list(v) for k, v in m.layers().items()}}, ensure_ascii=False))
