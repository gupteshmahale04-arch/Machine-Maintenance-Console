"""Train and export the DecisionTreeClassifier used by the Predictive Maintenance app.

Mirrors the notebook exactly:
  * drop UDI / Product ID
  * Power [W], Temp_diff [K], Overstrain engineered features
  * LabelEncoder on Type  ->  H=0, L=1, M=2
  * train_test_split(test_size=0.2, random_state=42)
  * DecisionTreeClassifier(random_state=42)

Usage:  python train_model.py
"""
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.metrics import accuracy_score, confusion_matrix, f1_score, precision_score, recall_score
from sklearn.model_selection import train_test_split
from sklearn.preprocessing import LabelEncoder
from sklearn.tree import DecisionTreeClassifier

BASE_DIR = Path(__file__).resolve().parent
DATA_PATH = BASE_DIR / "ai4i2020.csv"
MODEL_PATH = BASE_DIR / "model.pkl"

FEATURE_ORDER = [
    "Type",
    "Air temperature [K]",
    "Process temperature [K]",
    "Rotational speed [rpm]",
    "Torque [Nm]",
    "Tool wear [min]",
    "TWF",
    "HDF",
    "PWF",
    "OSF",
    "RNF",
    "Power [W]",
    "Temp_diff [K]",
    "Overstrain",
]


def train_and_save(data_path: Path = DATA_PATH, model_path: Path = MODEL_PATH, verbose: bool = True):
    if not data_path.exists():
        raise FileNotFoundError(f"Dataset not found at {data_path}. Place ai4i2020.csv next to train_model.py.")

    df = pd.read_csv(data_path, encoding="utf-8-sig")
    df = df.drop(columns=["UDI", "Product ID"])

    df["Power [W]"] = df["Torque [Nm]"] * (df["Rotational speed [rpm]"] * 2 * np.pi / 60)
    df["Temp_diff [K]"] = df["Process temperature [K]"] - df["Air temperature [K]"]
    df["Overstrain"] = df["Tool wear [min]"] * df["Torque [Nm]"]

    le = LabelEncoder()
    df["Type"] = le.fit_transform(df["Type"])  # classes_ = ['H', 'L', 'M'] -> 0, 1, 2

    X = df.drop("Machine failure", axis=1)[FEATURE_ORDER]
    y = df["Machine failure"]

    X_train, X_test, y_train, y_test = train_test_split(X, y, test_size=0.2, random_state=42)

    clf = DecisionTreeClassifier(random_state=42)
    clf.fit(X_train, y_train)

    if verbose:
        y_pred = clf.predict(X_test)
        print(f"Type encoding : {dict(zip(le.classes_, le.transform(le.classes_)))}")
        print(f"Train accuracy: {accuracy_score(y_train, clf.predict(X_train)):.4f}")
        print(f"Test accuracy : {accuracy_score(y_test, y_pred):.4f}")
        print(f"Precision     : {precision_score(y_test, y_pred):.4f}")
        print(f"Recall        : {recall_score(y_test, y_pred):.4f}")
        print(f"F1-score      : {f1_score(y_test, y_pred):.4f}")
        print(f"Confusion matrix:\n{confusion_matrix(y_test, y_pred)}")

    joblib.dump(clf, model_path)
    if verbose:
        print(f"Saved model to {model_path}")
    return clf


if __name__ == "__main__":
    train_and_save()
