import unittest
from unittest.mock import patch

from ml_service.features import FEATURE_NAMES, FEATURE_SCHEMA_VERSION, scale_vector
from ml_service.train_heads import conversion_target, teacher_action

class FeatureContractTests(unittest.TestCase):
    def test_schema_is_twelve_features(self):
        self.assertEqual(FEATURE_SCHEMA_VERSION, "v2.0")
        self.assertEqual(len(FEATURE_NAMES), 12)
        self.assertEqual(FEATURE_NAMES[0], "email_opens")
        self.assertEqual(FEATURE_NAMES[-1], "fatigue")

    def test_scale_vector_shape(self):
        vector = scale_vector({
            "email_opens": 3,
            "link_clicks": 1,
            "email_attempts": 1,
            "voice_attempts": 0,
            "hours_since_last_touch": 30,
            "engagement_score": 55,
            "email_consent": 1,
            "voice_consent": 1,
            "priority": 70,
            "status": "ENGAGED",
        })
        self.assertEqual(vector.shape, (1, 12))
        self.assertTrue(((vector >= 0) & (vector <= 1)).all())

    def test_teacher_does_not_recommend_call_without_voice_consent(self):
        action = teacher_action({
            "link_clicks": 3,
            "email_attempts": 1,
            "voice_attempts": 0,
            "hours_since_last_touch": 30,
            "email_consent": 1,
            "voice_consent": 0,
            "high_intent": 1,
        })
        self.assertNotEqual(action, 1)

    def test_conversion_label_requires_verified_engagement(self):
        self.assertEqual(conversion_target({
            "link_clicks": 0,
            "email_opens": 1,
            "engagement_score": 10,
        }), 0)
        self.assertEqual(conversion_target({
            "link_clicks": 1,
            "email_opens": 0,
            "engagement_score": 10,
        }), 1)

    def test_load_models_retrains_on_sklearn_pickle_mismatch(self):
        import ml_service.main as ml_main

        load_calls = {"count": 0}
        retrained = {"count": 0}
        sentinel_model = object()
        sentinel_session = object()

        def fake_joblib_load(_path):
            load_calls["count"] += 1
            if load_calls["count"] == 1:
                raise TypeError("__cinit__() takes exactly 4 positional arguments (3 given)")
            return sentinel_model

        def fake_train_and_save():
            retrained["count"] += 1

        with patch.object(ml_main.joblib, "load", side_effect=fake_joblib_load), \
             patch.object(ml_main, "train_and_save", side_effect=fake_train_and_save), \
             patch.object(ml_main.ort, "InferenceSession", return_value=sentinel_session):
            ml_main.load_models()

        self.assertEqual(retrained["count"], 1)
        self.assertIs(ml_main.delay_model, sentinel_model)
        self.assertIs(ml_main.conversion_model, sentinel_model)
        self.assertIs(ml_main.session, sentinel_session)

if __name__ == "__main__":
    unittest.main()
