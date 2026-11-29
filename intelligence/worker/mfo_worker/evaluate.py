"""Evaluation protocols for the conventional method families.

Supervised families are judged against honest baselines on an untouched later period:
rows are ordered by time, the last part is the test period, tuning uses only the period
before it, and the test period is scored once. Unsupervised families are exploratory: they
report structure and its stability, and their output is never accepted as a decision.
"""
import math
import warnings

import numpy as np
from sklearn.calibration import CalibratedClassifierCV
from sklearn.cluster import DBSCAN, AgglomerativeClustering
from sklearn.decomposition import PCA
from sklearn.dummy import DummyClassifier, DummyRegressor
from sklearn.ensemble import (HistGradientBoostingClassifier, HistGradientBoostingRegressor,
                              RandomForestClassifier, RandomForestRegressor)
from sklearn.feature_extraction.text import CountVectorizer
from sklearn.linear_model import LinearRegression, LogisticRegression
from sklearn.metrics import adjusted_rand_score, roc_auc_score, silhouette_score
from sklearn.naive_bayes import GaussianNB, MultinomialNB
from sklearn.neighbors import NearestNeighbors
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.svm import SVC, SVR
from sklearn.tree import DecisionTreeClassifier, DecisionTreeRegressor

SEED = 17
MAX_ROWS = 50000
MAX_FEATURES = 200
MIN_TRAIN = 40
MIN_TEST = 10
BOOTSTRAP = 1000

FAMILIES = {
    "M03": {"name": "decision-tree", "tasks": ["classify", "regress"]},
    "M04": {"name": "random-forest", "tasks": ["classify", "regress"]},
    "M05": {"name": "gradient-boosting", "tasks": ["classify", "regress"]},
    "M06": {"name": "svm", "tasks": ["classify", "regress"]},
    "M08": {"name": "naive-bayes", "tasks": ["classify", "text-classify"]},
    "M10": {"name": "hierarchical-clustering", "tasks": ["cluster"]},
    "M11": {"name": "pca", "tasks": ["reduce"]},
    "M17": {"name": "dbscan", "tasks": ["outliers"]},
}


class InputError(Exception):
    pass


def num(x):
    x = float(x)
    return round(x, 6) if math.isfinite(x) else None


# Small, fixed tuning grids. Each candidate is scored on the validation period only.
def candidates(family, task):
    classify = task in ("classify", "text-classify")
    if family == "M03":
        cls = DecisionTreeClassifier if classify else DecisionTreeRegressor
        return [cls(max_depth=d, min_samples_leaf=leaf, random_state=SEED) for d in (2, 3, 5) for leaf in (5, 20)]
    if family == "M04":
        cls = RandomForestClassifier if classify else RandomForestRegressor
        return [cls(n_estimators=200, max_depth=d, min_samples_leaf=5, random_state=SEED, n_jobs=1) for d in (4, 8, None)]
    if family == "M05":
        cls = HistGradientBoostingClassifier if classify else HistGradientBoostingRegressor
        return [cls(learning_rate=lr, max_depth=d, max_iter=200, random_state=SEED) for lr in (0.05, 0.1) for d in (2, 4)]
    if family == "M06":
        if classify:  # SVM scores are not probabilities; calibrate them on folds of the training period.
            return [make_pipeline(StandardScaler(), CalibratedClassifierCV(SVC(C=c, gamma="scale", random_state=SEED), cv=3, method="sigmoid"))
                    for c in (0.3, 1.0, 3.0)]
        return [make_pipeline(StandardScaler(), SVR(C=c, epsilon=eps)) for c in (0.3, 1.0, 3.0) for eps in (0.01, 0.1)]
    if family == "M08":
        if task == "text-classify":
            return [make_pipeline(CountVectorizer(lowercase=True, min_df=1, ngram_range=(1, n)), MultinomialNB(alpha=a))
                    for n in (1, 2) for a in (0.1, 1.0)]
        return [GaussianNB(var_smoothing=v) for v in (1e-9, 1e-6, 1e-3)]
    raise InputError("No supervised candidates for " + family)


def baselines(task):
    if task in ("classify", "text-classify"):
        out = [("prevalence", DummyClassifier(strategy="prior"))]
        if task == "classify":
            out.append(("logistic-regression", make_pipeline(StandardScaler(), LogisticRegression(max_iter=1000))))
        return out
    return [("median", DummyRegressor(strategy="median")), ("linear-regression", make_pipeline(StandardScaler(), LinearRegression()))]


def losses(model, x, y, task, classes):
    """Per-row loss: absolute error for regression, log loss for classification."""
    if task == "regress":
        return np.abs(y - model.predict(x))
    p = np.clip(model.predict_proba(x), 1e-6, 1 - 1e-6)
    index = {c: i for i, c in enumerate(model.classes_)}
    full = np.full((len(y), len(classes)), 1e-6)
    for c, i in index.items():
        full[:, classes.index(c)] = p[:, i]
    full = full / full.sum(axis=1, keepdims=True)
    return -np.log(full[np.arange(len(y)), [classes.index(v) for v in y]])


def bootstrap(diffs, base, rng):
    """95% interval of mean loss reduction and of relative improvement, paired over test rows."""
    n = len(diffs)
    idx = rng.integers(0, n, size=(BOOTSTRAP, n))
    d, b = diffs[idx].mean(axis=1), base[idx].mean(axis=1)
    rel = np.where(b > 0, d / np.where(b > 0, b, 1), np.nan)
    rel = rel[np.isfinite(rel)]
    q = lambda a: [num(np.quantile(a, 0.025)), num(np.quantile(a, 0.975))] if len(a) else None
    return q(d), q(rel)


def supervised(request, family, task):
    data, protocol = request.get("dataset") or {}, request.get("protocol") or {}
    rows = data.get("rows")
    if not isinstance(rows, list) or not rows or len(rows) > MAX_ROWS:
        raise InputError("1 to %d rows required" % MAX_ROWS)
    if any(not isinstance(r, dict) or not isinstance(r.get("at"), str) or "y" not in r for r in rows):
        raise InputError("Each row needs at (ISO time) and y")
    rows = sorted(rows, key=lambda r: r["at"])
    if task == "text-classify":
        if any(not isinstance(r.get("text"), str) or len(r["text"]) > 5000 for r in rows):
            raise InputError("Each row needs text up to 5000 characters")
        x = np.array([r["text"] for r in rows], dtype=object)
    else:
        names = data.get("featureNames")
        if not isinstance(names, list) or not 1 <= len(names) <= MAX_FEATURES:
            raise InputError("1 to %d featureNames required" % MAX_FEATURES)
        try:
            x = np.array([r["x"] for r in rows], dtype=float)
        except (KeyError, TypeError, ValueError):
            raise InputError("Each row needs x: a list of numbers")
        if x.ndim != 2 or x.shape[1] != len(names) or not np.isfinite(x).all():
            raise InputError("Every x must be finite and match featureNames")
    if task == "regress":
        try:
            y = np.array([r["y"] for r in rows], dtype=float)
        except (TypeError, ValueError):
            raise InputError("Regression targets must be numbers")
        if not np.isfinite(y).all():
            raise InputError("Regression targets must be finite")
    else:
        y = np.array([str(r["y"]) for r in rows], dtype=object)

    test_fraction = protocol.get("testFraction", 0.25)
    if not isinstance(test_fraction, (int, float)) or not 0.1 <= test_fraction <= 0.5:
        raise InputError("testFraction must be 0.1 to 0.5")
    # Split at a time boundary so rows sharing a timestamp never straddle train and test.
    times = [r["at"] for r in rows]
    cut = times[int(len(rows) * (1 - test_fraction))]
    n_dev = sum(1 for t in times if t < cut)
    dev_times = times[:n_dev]
    vcut = dev_times[int(n_dev * 0.8)] if n_dev else cut
    n_fit = sum(1 for t in dev_times if t < vcut)
    base = {"family": family, "kind": FAMILIES[family]["name"], "task": task, "gate": "G1",
            "split": {"testStarts": cut, "validationStarts": vcut, "fitRows": n_fit, "validationRows": n_dev - n_fit, "testRows": len(rows) - n_dev}}
    if n_fit < MIN_TRAIN or len(rows) - n_dev < MIN_TEST or n_dev - n_fit < 5:
        return {**base, "ok": True, "status": "deferred", "accepted": False,
                "reason": "At least %d fitting rows, 5 validation rows and %d later test rows are required" % (MIN_TRAIN, MIN_TEST)}
    classes = sorted(set(y.tolist())) if task != "regress" else None
    if classes is not None:
        counts = {c: int((y[:n_fit] == c).sum()) for c in classes}
        if len(classes) < 2 or len(classes) > 20 or min(counts.values()) < 5:
            return {**base, "ok": True, "status": "deferred", "accepted": False,
                    "reason": "2 to 20 classes, each with at least 5 fitting rows, are required", "classCounts": counts}

    xf, yf, xv, yv, xd, yd, xt, yt = x[:n_fit], y[:n_fit], x[n_fit:n_dev], y[n_fit:n_dev], x[:n_dev], y[:n_dev], x[n_dev:], y[n_dev:]

    def pick(models):
        best = None
        for label, m in models:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                m.fit(xf, yf)
                score = float(losses(m, xv, yv, task, classes).mean())
            if best is None or score < best[1]:
                best = (label, score, m)
        return best

    chosen = pick([(describe(m), m) for m in candidates(family, task)])
    reference = pick(baselines(task))
    model, baseline = chosen[2], reference[2]
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        model.fit(xd, yd)  # refit on the whole development period, then score the test period once
        baseline.fit(xd, yd)
        model_loss, base_loss = losses(model, xt, yt, task, classes), losses(baseline, xt, yt, task, classes)
    diffs = base_loss - model_loss
    rng = np.random.default_rng(SEED)
    interval, relative_interval = bootstrap(diffs, base_loss, rng)
    threshold = protocol.get("minRelativeImprovement")
    predeclared = isinstance(threshold, (int, float)) and 0 <= threshold < 1
    passes = bool(predeclared and relative_interval and relative_interval[0] is not None and relative_interval[0] > threshold)
    metric = "mean-absolute-error" if task == "regress" else "log-loss"
    out = {**base, "ok": True, "status": "evaluated", "accepted": False, "metric": metric,
           "model": {"params": chosen[0], "validationLoss": num(chosen[1]), "testLoss": num(model_loss.mean())},
           "baseline": {"kind": reference[0], "validationLoss": num(reference[1]), "testLoss": num(base_loss.mean())},
           "meanLossReduction": num(diffs.mean()), "interval95": interval,
           "relativeImprovement": num(diffs.mean() / base_loss.mean()) if base_loss.mean() > 0 else None,
           "relativeInterval95": relative_interval,
           "threshold": threshold if predeclared else None, "predeclared": predeclared, "passesThreshold": passes if predeclared else None,
           "note": "One untouched later period. Passing is evidence toward gate G3, not a promotion; it does not cover slices or drift."}
    if classes is not None:
        out["classes"] = classes
        out["testAccuracy"] = num((model.predict(xt) == yt).mean())
        if len(classes) == 2 and len(set(yt.tolist())) == 2:
            pos = list(model.classes_).index(classes[1])
            out["testAuc"] = num(roc_auc_score(yt == classes[1], model.predict_proba(xt)[:, pos]))
        per_class = {}
        pred = model.predict(xt)
        for c in classes:
            tp = int(((pred == c) & (yt == c)).sum())
            per_class[c] = {"support": int((yt == c).sum()), "precision": num(tp / max(1, int((pred == c).sum()))),
                            "recall": num(tp / max(1, int((yt == c).sum())))}
        out["perClass"] = per_class
    if family in ("M03", "M04"):
        imp = getattr(model, "feature_importances_", None)
        if imp is not None:
            names = data["featureNames"]
            out["featureImportance"] = sorted(({"feature": names[i], "importance": num(v)} for i, v in enumerate(imp)),
                                              key=lambda f: -(f["importance"] or 0))[:20]
    return out


def describe(model):
    est = model.steps[-1][1] if hasattr(model, "steps") else model
    if isinstance(est, CalibratedClassifierCV):
        est = est.estimator
    keep = ("max_depth", "min_samples_leaf", "n_estimators", "learning_rate", "C", "epsilon", "alpha", "var_smoothing")
    params = {k: v for k, v in est.get_params().items() if k in keep}
    if hasattr(model, "steps") and isinstance(model.steps[0][1], CountVectorizer):
        params["ngram_max"] = model.steps[0][1].ngram_range[1]
    return params


def matrix(request, cap):
    data = request.get("dataset") or {}
    rows, names = data.get("rows"), data.get("featureNames")
    if not isinstance(rows, list) or not 10 <= len(rows) <= cap:
        raise InputError("10 to %d rows required" % cap)
    if not isinstance(names, list) or not 2 <= len(names) <= MAX_FEATURES:
        raise InputError("2 to %d featureNames required" % MAX_FEATURES)
    if any(not isinstance(r, dict) or not isinstance(r.get("id"), str) for r in rows):
        raise InputError("Each row needs a string id")
    try:
        x = np.array([r["x"] for r in rows], dtype=float)
    except (KeyError, TypeError, ValueError):
        raise InputError("Each row needs x: a list of numbers")
    if x.ndim != 2 or x.shape[1] != len(names) or not np.isfinite(x).all():
        raise InputError("Every x must be finite and match featureNames")
    # Distance-based methods need comparable scales; constant columns stay at zero.
    return [r["id"] for r in rows], names, StandardScaler().fit_transform(x)


def explore(base, **fields):
    return {**base, "ok": True, "status": "exploratory", "accepted": False, **fields,
            "note": "Exploratory structure for a person to review. Groups and outliers are leads, not labels or proof."}


def hierarchical(request, base):
    ids, _, x = matrix(request, 3000)
    rng = np.random.default_rng(SEED)
    options = []
    for k in range(2, min(8, len(ids) - 1) + 1):
        labels = AgglomerativeClustering(n_clusters=k, linkage="ward").fit_predict(x)
        if len(set(labels)) < 2:
            continue
        stability = []
        for _ in range(20):  # refit on 80% resamples and compare with the full-data grouping
            idx = rng.choice(len(ids), size=max(k + 1, int(len(ids) * 0.8)), replace=False)
            sub = AgglomerativeClustering(n_clusters=k, linkage="ward").fit_predict(x[idx])
            stability.append(adjusted_rand_score(labels[idx], sub))
        options.append({"k": k, "silhouette": num(silhouette_score(x, labels)), "stability": num(np.mean(stability)),
                        "sizes": sorted(np.bincount(labels).tolist(), reverse=True), "_labels": labels})
    if not options:
        return explore(base, options=[], chosen=None, reason="No grouping with at least two groups")
    chosen = max(options, key=lambda o: (o["silhouette"] or -1))
    groups = {str(i): [ids[j] for j in np.flatnonzero(chosen["_labels"] == i)][:200] for i in sorted(set(chosen["_labels"].tolist()))}
    for o in options:
        o.pop("_labels")
    return explore(base, options=options, chosen={k: chosen[k] for k in ("k", "silhouette", "stability")},
                   stable=bool(chosen["stability"] is not None and chosen["stability"] >= 0.75), groups=groups)


def pca(request, base):
    _, names, x = matrix(request, MAX_ROWS)
    model = PCA(random_state=SEED).fit(x)
    ratio = model.explained_variance_ratio_
    cum = np.cumsum(ratio)
    rng = np.random.default_rng(SEED)
    agreement = []
    for _ in range(20):  # does the first component survive resampling? (sign is arbitrary, so compare |cosine|)
        idx = rng.choice(len(x), size=len(x), replace=True)
        first = PCA(n_components=1, random_state=SEED).fit(x[idx]).components_[0]
        agreement.append(abs(float(np.dot(first, model.components_[0]))))
    components = []
    for i in range(min(5, len(ratio))):
        top = np.argsort(-np.abs(model.components_[i]))[:5]
        components.append({"component": i + 1, "explainedVariance": num(ratio[i]),
                           "largestLoadings": [{"feature": names[j], "loading": num(model.components_[i][j])} for j in top]})
    return explore(base, components=components,
                   componentsFor80Percent=int(np.searchsorted(cum, 0.8) + 1), componentsFor90Percent=int(np.searchsorted(cum, 0.9) + 1),
                   firstComponentStability=num(np.mean(agreement)),
                   note2="Components are combinations of scaled features with no assigned business meaning. Use them as model inputs only after a downstream comparison shows they help.")


def dbscan(request, base):
    ids, _, x = matrix(request, 20000)
    min_samples = int(min(max(4, 2 * x.shape[1]), max(4, len(ids) // 5)))
    dist = NearestNeighbors(n_neighbors=min_samples).fit(x).kneighbors(x)[0][:, -1]
    grid = []
    for q in (0.80, 0.85, 0.90, 0.95, 0.98):
        eps = float(np.quantile(dist, q))
        if eps <= 0:
            continue
        labels = DBSCAN(eps=eps, min_samples=min_samples).fit_predict(x)
        grid.append({"quantile": q, "eps": num(eps), "clusters": int(len(set(labels)) - (1 if -1 in labels else 0)),
                     "outlierShare": num((labels == -1).mean()), "_out": set(np.flatnonzero(labels == -1).tolist())})
    if not grid:
        return explore(base, grid=[], outliers=[], reason="All rows are identical after scaling")
    # Sensitivity: how much the outlier set changes between neighbouring eps values.
    for a, b in zip(grid, grid[1:]):
        union = a["_out"] | b["_out"]
        b["overlapWithPrevious"] = num(len(a["_out"] & b["_out"]) / len(union)) if union else 1.0
    chosen = grid[len(grid) // 2]
    persistent = set.intersection(*(g["_out"] for g in grid)) if grid else set()
    chosen_out = sorted(chosen["_out"])
    outliers = [{"id": ids[i], "inEveryGridSetting": i in persistent} for i in chosen_out][:100]
    for g in grid:
        g.pop("_out")
    return explore(base, minSamples=min_samples, grid=grid, chosenEps=chosen["eps"], outlierCount=len(chosen_out), outliers=outliers)


def run(request):
    family, task = request.get("family"), request.get("task")
    if family not in FAMILIES:
        raise InputError("Unknown family; the worker runs " + ", ".join(FAMILIES))
    if task not in FAMILIES[family]["tasks"]:
        raise InputError(family + " supports tasks: " + ", ".join(FAMILIES[family]["tasks"]))
    if task in ("classify", "regress", "text-classify"):
        return supervised(request, family, task)
    base = {"family": family, "kind": FAMILIES[family]["name"], "task": task, "gate": "G1"}
    return {"M10": hierarchical, "M11": pca, "M17": dbscan}[family](request, base)
