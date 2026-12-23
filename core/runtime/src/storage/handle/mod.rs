//! Dedicated FIFO SQLite writer thread and `r2d2_sqlite` read-only connection pool handle facade.

mod store_handle;

pub(crate) use self::store_handle::{PendingStoreWrite, StoreHandle};
