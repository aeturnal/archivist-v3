import sys
import unittest
from importlib.metadata import version

import tiktoken


class TestEnvironment(unittest.TestCase):
    def test_python_version(self):
        self.assertEqual(sys.version_info[:2], (3, 12))

    def test_package_versions(self):
        self.assertEqual(version("docling"), "2.118.1")
        self.assertEqual(version("docling-core"), "2.91.0")
        self.assertEqual(version("tiktoken"), "0.12.0")
        self.assertEqual(version("semchunk"), "3.2.5")

    def test_tiktoken_encoding(self):
        self.assertEqual(tiktoken.get_encoding("cl100k_base").name, "cl100k_base")


if __name__ == "__main__":
    unittest.main()
