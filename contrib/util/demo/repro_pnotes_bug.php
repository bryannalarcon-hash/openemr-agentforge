<?php

declare(strict_types=1);

$_GET['site'] = 'default';
$ignoreAuth = true;
$sessionAllowWrite = true;

require_once '/var/www/localhost/htdocs/openemr/interface/globals.php';
require_once '/var/www/localhost/htdocs/openemr/library/sql.inc.php';

function check(string $label, callable $fn, string $expected): void {
    try {
        $result = $fn();
        $status = $result === $expected ? 'PASS' : 'FAIL';
        echo "$status [$label]  got: $result  expected: $expected\n";
    } catch (\Throwable $e) {
        $status = $expected === '__THROWS__' ? 'PASS' : 'FAIL';
        echo "$status [$label]  threw: " . $e->getMessage() . "\n";
    }
}

// All five sort columns the message center allows
check('long pnotes.date',          fn() => escape_sql_column_name('pnotes.date',          ['users','patient_data','pnotes'], true, true), '`pnotes`.`date`');
check('long pnotes.title',         fn() => escape_sql_column_name('pnotes.title',         ['users','patient_data','pnotes'], true, true), '`pnotes`.`title`');
check('long pnotes.message_status',fn() => escape_sql_column_name('pnotes.message_status',['users','patient_data','pnotes'], true, true), '`pnotes`.`message_status`');
check('long users.lname',          fn() => escape_sql_column_name('users.lname',          ['users','patient_data','pnotes'], true, true), '`users`.`lname`');
check('long patient_data.lname',   fn() => escape_sql_column_name('patient_data.lname',   ['users','patient_data','pnotes'], true, true), '`patient_data`.`lname`');

// Short form still works (no dot)
check('short fname',               fn() => escape_sql_column_name('fname', ['patient_data'], false, true), '`fname`');

// Security guardrail still rejects unknown columns
check('reject unknown column',     fn() => escape_sql_column_name('pnotes.password_hash', ['users','patient_data','pnotes'], true, true), '__THROWS__');
check('reject backtick injection', fn() => escape_sql_column_name('pnotes`.`date',         ['users','patient_data','pnotes'], true, true), '__THROWS__');
