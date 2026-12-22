import json
import time
import unittest
from unittest.mock import Mock

from .ctl_client import CtlClient, CtlError


class ControlClientTests(unittest.TestCase):
    def client(self):
        client = CtlClient("test", timeout=0.03)
        client._file = Mock()
        client._file.write.side_effect = lambda data: len(data)
        return client

    def test_no_response_has_a_real_deadline(self):
        client = self.client()
        client._file.read.return_value = None
        start = time.monotonic()
        with self.assertRaises(CtlError) as caught:
            client.call("time.get")
        self.assertEqual(caught.exception.code, -2)
        self.assertLess(time.monotonic() - start, 0.5)

    def test_late_response_cannot_satisfy_the_next_request(self):
        client = self.client()
        client._next_id = 2
        client._file.read.return_value = (
            b'{"jsonrpc":"2.0","id":1,"result":"late"}\n'
            b'{"jsonrpc":"2.0","id":2,"result":"current"}\n')
        self.assertEqual(client.call("time.get"), "current")

    def test_partial_writes_and_fragmented_reads(self):
        client = self.client()
        written = bytearray()
        def write(data):
            written.extend(data[:3])
            return min(3, len(data))
        client._file.write.side_effect = write
        client._file.read.side_effect = [None, b'{"jsonrpc":"2.0",', b'"id":1,"result":7}\n']
        self.assertEqual(client.call("time.get"), 7)
        self.assertEqual(json.loads(written), {"jsonrpc": "2.0", "id": 1, "method": "time.get"})

    def test_partial_request_timeout_closes_the_pipe(self):
        client = self.client()
        pipe = client._file
        pipe.write.return_value = None
        pipe.write.side_effect = None
        with self.assertRaises(CtlError) as caught:
            client.call("time.get")
        self.assertEqual(caught.exception.code, -2)
        self.assertIsNone(client._file)
        pipe.close.assert_called_once()

    def test_invalid_or_future_response_is_an_error(self):
        for response in (b'broken\n', b'[]\n', b'{"jsonrpc":"2.0","id":4,"result":7}\n'):
            client = self.client()
            client._file.read.return_value = response
            with self.assertRaises(CtlError) as caught:
                client.call("time.get")
            self.assertEqual(caught.exception.code, -4)
            self.assertIsNone(client._file)

    def test_protocol_error_retains_stable_engine_code(self):
        client = self.client()
        client._file.read.return_value = b'{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"bad","data":{"code":"NV-CTL-0001"}}}\n'
        with self.assertRaises(CtlError) as caught:
            client.call("invalid")
        self.assertEqual(caught.exception.nv_code, "NV-CTL-0001")

    def test_malformed_error_and_missing_result_are_protocol_errors(self):
        for fields in ({}, {"error": None}, {"error": []}, {"error": {"code": -1}},
                       {"error": {"code": False, "message": "bad"}},
                       {"result": None, "error": {"code": -1, "message": "bad"}}):
            client = self.client()
            client._file.read.return_value = (json.dumps({"jsonrpc": "2.0", "id": 1, **fields}) + "\n").encode()
            with self.assertRaises(CtlError) as caught:
                client.call("invalid")
            self.assertEqual(caught.exception.code, -4)
            self.assertIsNone(client._file)

    def test_engine_error_data_may_be_any_json_value(self):
        client = self.client()
        client._file.read.return_value = b'{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"bad","data":7}}\n'
        with self.assertRaises(CtlError) as caught:
            client.call("invalid")
        self.assertEqual(caught.exception.code, -1)
        self.assertEqual(str(caught.exception), "bad")
