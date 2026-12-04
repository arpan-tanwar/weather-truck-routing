"""Route names from highway refs (domain.naming)."""

from __future__ import annotations

import pytest

from routing.domain.naming import (
    RoadStep,
    distinct_names,
    main_roads,
    normalize_ref,
    route_roads,
    split_refs,
)

MI = 1609.344


def step(refs: str | None, miles: float, name: str = "") -> RoadStep:
    return RoadStep(refs=split_refs(refs), name=name, distance_m=miles * MI)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("I 35E", "I-35E"),
        ("us 287", "US-287"),
        ("TX 130 Toll", "TX-130 Toll"),
        ("I-25", "I-25"),
        ("Loop 1", "LOOP-1"),
        ("Purple Heart Trail", "Purple Heart Trail"),
    ],
)
def test_normalize_ref(raw: str, expected: str) -> None:
    assert normalize_ref(raw) == expected


def test_split_refs() -> None:
    assert split_refs("I 70; US 40") == ("I-70", "US-40")
    assert split_refs(None) == ()
    assert split_refs(" ; ") == ()


def test_dallas_denver_fastest_route() -> None:
    """Shaped like OSRM's real steps: concurrent US routes credited to the longer one."""
    steps = [
        step("US 81; US 287", 103),
        step("US 287", 200, "US Highway 287"),
        step("US 87; US 287", 31),
        step("US 87; US 385", 56),
        step("US 64; US 87", 79, "Raton Highway"),
        step("I 25", 214),
        step(None, 12, "East 11th Street"),
    ]
    assert main_roads(steps) == ["US-287", "US-87", "I-25"]


def test_interstate_beats_concurrent_us_highway() -> None:
    """'Dwight D. Eisenhower Highway' (I-70; US-40) is named by its Interstate."""
    steps = [
        step("I 35; US 77", 190, "World War II Veterans Memorial Highway"),
        step("I 135; US 81", 82),
        step("I 70; US 40", 414, "Dwight D. Eisenhower Highway"),
    ]
    assert main_roads(steps) == ["I-35", "I-135", "I-70"]


def test_minor_roads_are_left_out() -> None:
    steps = [step("I 35", 75), step("FM 306", 2), step("Loop 410", 2)]
    assert main_roads(steps) == ["I-35"]


def test_falls_back_to_named_roads_without_refs() -> None:
    steps = [step(None, 3, "Main Street"), step(None, 10, "River Road"), step(None, 1, "Elm")]
    assert route_roads(steps) == ["Main Street", "River Road"]


def test_no_steps() -> None:
    assert route_roads([]) == []


def test_routes_sharing_main_roads_get_distinct_labels() -> None:
    a = [step("I 35", 60), step("I 10", 30), step("FM 1", 5)]
    b = [step("I 35", 55), step("I 10", 35), step("TX 46", 6)]
    names = distinct_names([a, b])
    assert names[0] != names[1]
    assert names == [["I-35", "I-10", "FM-1"], ["I-35", "I-10", "TX-46"]]


def test_distinct_labels_are_left_alone() -> None:
    a = [step("I 35", 60)]
    b = [step("US 183", 60)]
    assert distinct_names([a, b]) == [["I-35"], ["US-183"]]
